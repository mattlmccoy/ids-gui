/* Persistent browser/USB incident recorder for overnight shutdown diagnosis. */

import store from './state.js';

const LOG_KEY = 'ids.systemIncidentLog.v1';
const SESSION_KEY = 'ids.systemIncidentSession.v1';
const MAX_INCIDENTS = 500;
const HEARTBEAT_INTERVAL_MS = 15_000;
const UNCLEAN_SESSION_AGE_MS = 45_000;
const EXECUTION_GAP_MS = 120_000;
const MAIN_THREAD_STALL_MS = 2_000;
const HEAP_WARNING_MB = [512, 1024, 2048];

let initialized = false;
let heartbeatTimer = null;
let sessionId = '';
let sessionStartedAt = '';
let sessionMode = 'serial';
let lastTelemetryAt = null;
let heapWarningsRaised = 0;

export function initIncidentLog({ mode = 'serial' } = {}) {
  if (initialized) return;
  // Chrome pre-loads ("prerenders") the page while the address is being typed. A prerender runs
  // this code hidden and is then thrown away, but it used to overwrite the live session's marker
  // and silently stop that session's heartbeat. Only start once the page is really shown.
  if (typeof document !== 'undefined' && document.prerendering) {
    document.addEventListener('prerenderingchange', () => initIncidentLog({ mode }), { once: true });
    return;
  }
  initialized = true;
  sessionMode = mode;

  const now = Date.now();
  const previous = readJson(SESSION_KEY, null);
  const interruption = classifyPriorSession(previous, now, UNCLEAN_SESSION_AGE_MS);
  if (interruption) {
    recordIncident('unclean-session-end', 'warning', 'Previous IDS session stopped without recording a normal page exit.', interruption);
  }

  sessionId = createId();
  sessionStartedAt = new Date(now).toISOString();
  writeSession({
    id: sessionId,
    active: true,
    cleanExit: false,
    mode,
    startedAt: sessionStartedAt,
    heartbeatAt: new Date(now).toISOString(),
    connection: store.connection,
    visibility: pageVisibility(),
    lastTelemetryAt: null,
    heapMB: heapMB()
  });
  recordIncident('app-start', 'info', 'IDS application started.', { mode, visibility: pageVisibility() });

  store.on('connection', connection => {
    recordIncident('connection-state', connection === 'ERROR' ? 'error' : 'info', `Connection state changed to ${connection}.`, {
      connection,
      visibility: pageVisibility()
    });
    updateHeartbeat();
  });
  store.on('data', () => { lastTelemetryAt = new Date().toISOString(); });

  heartbeatTimer = setInterval(updateHeartbeat, HEARTBEAT_INTERVAL_MS);
  observeMainThreadStalls();

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      recordIncident('page-visibility', 'info', `IDS page became ${document.visibilityState}.`, {
        visibility: document.visibilityState,
        connection: store.connection
      });
      updateHeartbeat();
    });
    document.addEventListener('freeze', () => recordIncident('page-freeze', 'warning', 'Browser froze the IDS page.', {
      connection: store.connection,
      visibility: pageVisibility()
    }));
    document.addEventListener('resume', () => {
      recordIncident('page-resume', 'info', 'Browser resumed the IDS page.', {
        connection: store.connection,
        visibility: pageVisibility()
      });
      markSessionActive();
    });
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', event => {
      if (!event.persisted) return;
      recordIncident('page-restored', 'info', 'IDS page was restored from browser cache.', { connection: store.connection });
      markSessionActive();
    });
    window.addEventListener('pagehide', event => markSessionExit('pagehide', { persisted: !!event.persisted }));
    window.addEventListener('beforeunload', () => markSessionExit('beforeunload'));
  }
}

export function recordIncident(type, severity, message, details = {}) {
  const entry = {
    id: createId(),
    at: new Date().toISOString(),
    sessionId: sessionId || null,
    type: String(type || 'incident'),
    severity: ['info', 'warning', 'error'].includes(severity) ? severity : 'info',
    message: String(message || ''),
    details: cleanDetails(details)
  };
  const entries = trimIncidents([...getIncidentLog(), entry], MAX_INCIDENTS);
  writeJson(LOG_KEY, entries);
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ids-incident-recorded', { detail: entry }));
  }
  return entry;
}

export function getIncidentLog() {
  const stored = readJson(LOG_KEY, []);
  return Array.isArray(stored) ? stored.filter(validEntry) : [];
}

export function clearIncidentLog() {
  writeJson(LOG_KEY, []);
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ids-incident-recorded', { detail: null }));
  }
}

export function downloadIncidentLog() {
  const incidents = getIncidentLog();
  const payload = {
    schema: 'ids-system-incidents-v1',
    exportedAt: new Date().toISOString(),
    build: typeof document !== 'undefined' ? document.querySelector('meta[name="ids-build-commit"]')?.content || 'local' : 'unknown',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
    incidents,
    note: 'A power loss cannot execute JavaScript. unclean-session-end entries are inferred on the next launch from the last durable heartbeat.'
  };
  downloadJson(payload, `ids-system-incidents-${fileTimestamp()}.json`);
  return incidents.length;
}

export function classifyPriorSession(marker, now = Date.now(), staleMs = UNCLEAN_SESSION_AGE_MS) {
  if (!marker || marker.active !== true || marker.cleanExit === true) return null;
  const heartbeatMs = Date.parse(marker.heartbeatAt || marker.startedAt || '');
  if (!Number.isFinite(heartbeatMs) || now - heartbeatMs < staleMs) return null;
  return {
    previousSessionId: marker.id || null,
    previousStartedAt: marker.startedAt || null,
    lastHeartbeatAt: marker.heartbeatAt || null,
    lastTelemetryAt: marker.lastTelemetryAt || null,
    lastConnection: marker.connection || 'unknown',
    lastVisibility: marker.visibility || 'unknown',
    lastHeapMB: Number.isFinite(marker.heapMB) ? marker.heapMB : null,
    detectedAfterMs: Math.max(0, now - heartbeatMs)
  };
}

/**
 * Whether this session may write the shared heartbeat marker. Another page instance can take the
 * marker over (a second tab, or a Chrome prerender that was then discarded). Previously the live
 * session gave up its heartbeat forever in that case; now it reclaims a marker whose owner has
 * exited or stopped beating, while still deferring to another instance that is genuinely alive.
 */
export function canClaimSessionMarker(marker, ownId, now = Date.now(), staleMs = UNCLEAN_SESSION_AGE_MS) {
  if (!ownId) return false;
  if (!marker || typeof marker !== 'object' || marker.id === ownId) return true;
  if (marker.active !== true || marker.cleanExit === true) return true;
  const heartbeatMs = Date.parse(marker.heartbeatAt || marker.startedAt || '');
  return !Number.isFinite(heartbeatMs) || now - heartbeatMs >= staleMs;
}

export function trimIncidents(entries, max = MAX_INCIDENTS) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(validEntry).slice(-Math.max(1, max));
}

function markSessionExit(trigger, extra = {}) {
  if (!sessionId) return;
  recordIncident('page-exit', 'info', `IDS page exit observed (${trigger}).`, {
    trigger,
    connection: store.connection,
    visibility: pageVisibility(),
    lastTelemetryAt,
    ...extra
  });
  const current = readJson(SESSION_KEY, {});
  if (current.id !== sessionId) return;
  writeSession({ ...current, active: false, cleanExit: true, exitTrigger: trigger, exitedAt: new Date().toISOString(), lastTelemetryAt });
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

function markSessionActive() {
  const current = readJson(SESSION_KEY, {});
  if (current.id === sessionId) writeSession({ ...current, active: true, cleanExit: false, exitedAt: null, exitTrigger: null });
  if (!heartbeatTimer) heartbeatTimer = setInterval(updateHeartbeat, HEARTBEAT_INTERVAL_MS);
  updateHeartbeat();
}

function updateHeartbeat() {
  const stored = readJson(SESSION_KEY, {});
  const now = Date.now();
  if (!canClaimSessionMarker(stored, sessionId, now)) return;
  const current = stored?.id === sessionId ? stored : {
    id: sessionId, mode: sessionMode, startedAt: sessionStartedAt, reclaimedFrom: stored?.id || null
  };
  const previousHeartbeatMs = Date.parse(current.heartbeatAt || '');
  if (current.active === true && Number.isFinite(previousHeartbeatMs) && now - previousHeartbeatMs >= EXECUTION_GAP_MS) {
    recordIncident('execution-gap', 'warning', 'IDS browser execution paused for at least two minutes.', {
      previousHeartbeatAt: current.heartbeatAt,
      resumedAt: new Date(now).toISOString(),
      gapMs: now - previousHeartbeatMs,
      previousConnection: current.connection || 'unknown',
      previousVisibility: current.visibility || 'unknown',
      lastTelemetryAt: current.lastTelemetryAt || null
    });
  }
  writeSession({
    ...current,
    active: true,
    cleanExit: false,
    heartbeatAt: new Date(now).toISOString(),
    connection: store.connection,
    visibility: pageVisibility(),
    lastTelemetryAt,
    heapMB: heapMB()
  });
  checkHeapGrowth();
}

/* A frozen page shows plain grey when brought back to the front and stops polling the controller.
   Long tasks are reported once they finish, so any multi-second freeze that recovers is captured
   with its length; one that never recovers shows up as the last heartbeat on the next launch. */
function observeMainThreadStalls() {
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.duration < MAIN_THREAD_STALL_MS) continue;
        recordIncident('main-thread-stall', 'warning', `IDS page was frozen for ${(entry.duration / 1000).toFixed(1)} s.`, {
          durationMs: Math.round(entry.duration),
          startedAt: new Date(performance.timeOrigin + entry.startTime).toISOString(),
          connection: store.connection,
          visibility: pageVisibility(),
          heapMB: heapMB()
        });
      }
    });
    observer.observe({ type: 'longtask', buffered: true });
  } catch (_) { /* longtask timing unavailable */ }
}

function checkHeapGrowth() {
  const mb = heapMB();
  if (!Number.isFinite(mb)) return;
  while (heapWarningsRaised < HEAP_WARNING_MB.length && mb >= HEAP_WARNING_MB[heapWarningsRaised]) {
    recordIncident('memory-high', 'warning', `IDS page memory reached ${mb} MB.`, {
      heapMB: mb,
      thresholdMB: HEAP_WARNING_MB[heapWarningsRaised],
      sessionStartedAt,
      visibility: pageVisibility()
    });
    heapWarningsRaised += 1;
  }
}

function heapMB() {
  const used = globalThis.performance?.memory?.usedJSHeapSize;
  return Number.isFinite(used) ? Math.round(used / 1e6) : null;
}

function writeSession(value) { writeJson(SESSION_KEY, value); }
function pageVisibility() { return typeof document !== 'undefined' ? document.visibilityState : 'unknown'; }
function createId() { return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`; }
function validEntry(entry) { return !!entry && typeof entry === 'object' && typeof entry.at === 'string' && typeof entry.type === 'string'; }

function cleanDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  const result = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || typeof value === 'function') continue;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) result[key] = value;
    else if (Array.isArray(value)) result[key] = value.slice(0, 20).map(item => String(item));
    else result[key] = String(value);
  }
  return result;
}

function readJson(key, fallback) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) { return fallback; }
}

function writeJson(key, value) {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch (_) { /* storage unavailable/full */ }
}

function downloadJson(payload, filename) {
  if (typeof document === 'undefined') return;
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function fileTimestamp() { return new Date().toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z'); }
