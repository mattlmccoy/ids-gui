/* ===== serial.js — Web Serial API layer =====
   Preferred path: the USB link runs in a background thread (js/serial-worker.js) so a frozen
   screen cannot stop the controller from being polled. This page only picks the device (that
   needs the operator's click) and relays telemetry, commands and incidents. If the browser cannot
   run Web Serial in a worker, the original in-page link below is used unchanged. */

import store from './state.js';
import { handleSimulatedCommand } from './firmware-simulator.js';
import { shouldAutoReconnect, selectReconnectPort, nextReconnectDelayMs, isTelemetryStale, STALE_TELEMETRY_MS, shouldRecordReconnectAttempt } from './serial-reconnect.js';
import { recordIncident } from './incident-log.js';
import {
  ARDUINO_VENDOR_ID, BAUD_RATE, BUFFER_MAX, LINK_PROBE_TIMEOUT_MS,
  createFrameParser, clampPollInterval, normalizeFreezeStopMinutes, pickAutoConnectPort
} from './serial-link.js';
import { normalizeTempControlConfig } from './temp-control.js';

const NOMINAL_POLL_INTERVAL_MS = 1000;
const FREEZE_STOP_PREF_KEY = 'ids.linkFreezeStopMinutes';
const TEMP_CONTROL_KEY = 'ids.tempControl.v1';
// '0' only after the operator pressed Disconnect; otherwise the page reconnects itself on load.
const AUTO_CONNECT_KEY = 'ids.autoConnect';

let port = null;
let reader = null;
let writer = null;
let readLoopActive = false;
let readLoopPromise = null;
let pollTimer = null;
let pollIntervalMs = NOMINAL_POLL_INTERVAL_MS;
let autoReconnect = true;
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastFrameAt = 0;
let staleWatchdogTimer = null;
let lastReconnectPortCount = null;
let lastReconnectError = '';

/* ---------- JSON frame parser (shared with the background link) ---------- */

const parser = createFrameParser(BUFFER_MAX);

function parseFrames(chunk) {
  const { frames, overflowBytes } = parser.push(chunk);
  if (overflowBytes) {
    console.warn('[serial] Buffer overflow, discarding', overflowBytes, 'bytes');
    store.log('warning', `Serial buffer overflow (${overflowBytes} bytes) — data discarded`);
  }
  return frames;
}

/* ---------- Read Loop ---------- */

async function readLoop() {
  readLoopActive = true;
  const decoder = new TextDecoder();

  while (readLoopActive && port?.readable) {
    try {
      reader = port.readable.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        const frames = parseFrames(text);
        for (const obj of frames) {
          store.setData(obj);
        }
        if (frames.length) lastFrameAt = Date.now();
      }
    } catch (err) {
      if (readLoopActive) {
        console.error('[serial] Read error:', err);
        store.log('error', `Serial read error: ${err.message}`);
        recordIncident('serial-read-error', 'error', `Serial read failed: ${err.message}`, errorDetails(err));
        store.setConnection('ERROR');
      }
    } finally {
      try { reader?.releaseLock(); } catch (_) { /* ignore */ }
      reader = null;
    }
    // If we get here and readLoop is still active, the stream ended unexpectedly
    if (readLoopActive) {
      store.log('warning', 'Serial stream ended — device may have disconnected');
      recordIncident('serial-stream-ended', 'warning', 'Serial stream ended unexpectedly.', {
        visibility: pageVisibility(),
        port: portDescription(port)
      });
      // Not awaited: disconnect() waits for this loop to finish releasing the port.
      void disconnect('unexpected');
      break;
    }
  }
}

/* ---------- Polling ---------- */

function startPolling() {
  stopPolling();
  lastFrameAt = Date.now(); // reset the stale clock so the watchdog doesn't fire before the first frame
  send('{"GET":"ALL"}'); // immediate first poll so telemetry populates without waiting a full interval
  pollTimer = setInterval(() => {
    send('{"GET":"ALL"}');
  }, pollIntervalMs);
  // Watchdog: a soft reset / power-cycle can leave the USB CDC port open but silent, so no
  // 'disconnect' event or read error ever fires. If telemetry goes quiet, force a reconnect.
  staleWatchdogTimer = setInterval(() => {
    if (store.connection === 'CONNECTED' && isTelemetryStale(lastFrameAt, Date.now(), STALE_TELEMETRY_MS)) {
      store.log('warning', 'No telemetry for 8 s — controller may have reset; reconnecting…');
      recordIncident('telemetry-stale', 'warning', 'No valid telemetry frame arrived for 8 seconds; reconnect requested.', {
        lastFrameAgeMs: Date.now() - lastFrameAt,
        visibility: pageVisibility(),
        port: portDescription(port)
      });
      disconnect('unexpected');
    }
  }, 2000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (staleWatchdogTimer) { clearInterval(staleWatchdogTimer); staleWatchdogTimer = null; }
}


/* ---------- Auto-reconnect ---------- */

function attachDisconnectListener() {
  // A reopened port object is reused across reconnects, so guard against stacking
  // duplicate handlers (each would fire its own disconnect on the next drop).
  if (!port || port.__idsDisconnectBound) return;
  port.__idsDisconnectBound = true;
  port.addEventListener('disconnect', () => {
    store.log('warning', 'USB device disconnected');
    recordIncident('usb-disconnected', 'error', 'The browser reported that the USB serial device was physically/logically disconnected.', {
      visibility: pageVisibility(),
      port: portDescription(port)
    });
    disconnect('unexpected');
  });
}

/** Write straight to the port, bypassing the CONNECTED gate in send(). */
async function writeRaw(jsonStr) {
  if (!writer) throw new Error('no writer');
  await writer.write(new TextEncoder().encode(jsonStr + '\n'));
}

function startReadLoop() {
  readLoopActive = true;
  readLoopPromise = readLoop().catch(err => console.error('[serial] readLoop exited:', err));
}

/**
 * Fully release the port. The read loop holds the readable stream's lock, so the reader must be
 * cancelled AND the loop allowed to release the lock before close() can succeed. Previously these
 * steps were fire-and-forget: close() failed silently, the port stayed open, and every other
 * reconnect attempt died with "The port is already open", doubling recovery time after a USB drop.
 */
async function releasePort() {
  readLoopActive = false;
  const activeReader = reader;
  if (activeReader) { try { await activeReader.cancel(); } catch (_) { /* ignore */ } }
  const loop = readLoopPromise;
  readLoopPromise = null;
  if (loop) await loop;
  try { reader?.releaseLock(); } catch (_) { /* ignore */ }
  reader = null;
  try { writer?.releaseLock(); } catch (_) { /* ignore */ }
  writer = null;
  const closing = port;
  port = null;
  if (closing) { try { await closing.close(); } catch (_) { /* already closed / device gone */ } }
}

/**
 * Prove the reopened link works in both directions before declaring CONNECTED.
 * After a power-cycle the browser can reopen a stale port handle that accepts open()
 * but never carries traffic — which previously surfaced as "connected but nothing works".
 */
function probeLink(timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      off();
      resolve(value);
    };
    const off = store.on('data', () => finish(true));
    const timer = setTimeout(() => finish(false), timeoutMs);
    writeRaw('{"GET":"ALL"}').catch(() => finish(false));
  });
}

function cancelReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectAttempts = 0;
  lastReconnectPortCount = null;
  lastReconnectError = '';
}

function beginAutoReconnect() {
  if (store.connection !== 'RECONNECTING') {
    store.setConnection('RECONNECTING');
    store.log('info', 'Controller lost — attempting to reconnect (telemetry only)…');
    recordIncident('reconnect-started', 'warning', 'Automatic serial reconnection started.', { visibility: pageVisibility() });
  }
  if (reconnectTimer) return; // an attempt is already scheduled
  scheduleReconnect(nextReconnectDelayMs(reconnectAttempts));
}

function scheduleReconnect(delay) {
  reconnectTimer = setTimeout(tryReconnect, delay);
}

async function tryReconnect() {
  reconnectTimer = null;
  if (!autoReconnect) { cancelReconnect(); return; }
  reconnectAttempts += 1;
  const sampled = shouldRecordReconnectAttempt(reconnectAttempts);
  if (sampled) recordIncident('reconnect-attempt', 'info', `Serial reconnect attempt ${reconnectAttempts}.`, { visibility: pageVisibility() });
  try {
    const ports = await navigator.serial.getPorts();
    const target = selectReconnectPort(ports, ARDUINO_VENDOR_ID);
    if (sampled || ports.length !== lastReconnectPortCount) {
      recordIncident('reconnect-ports', 'info', `Reconnect attempt ${reconnectAttempts} can see ${ports.length} previously authorized serial port(s).`, {
        portCount: ports.length,
        selectedPort: portDescription(target)
      });
    }
    lastReconnectPortCount = ports.length;
    if (target) {
      port = target;
      await port.open({ baudRate: BAUD_RATE });
      writer = port.writable.getWriter();
      parser.reset();
      attachDisconnectListener();
      startReadLoop();
      // Only claim CONNECTED once the controller actually answers; otherwise tear the
      // half-open port down and try again, instead of sitting in a dead "connected" state.
      const alive = await probeLink(LINK_PROBE_TIMEOUT_MS);
      if (!alive) throw new Error('port reopened but the controller did not respond');
      store.setConnection('CONNECTED');
      store.log('info', `Reconnected at ${BAUD_RATE} baud (attempt ${reconnectAttempts})`);
      recordIncident('reconnect-success', 'info', `Serial reconnection succeeded on attempt ${reconnectAttempts}.`, {
        port: portDescription(port),
        visibility: pageVisibility()
      });
      reconnectAttempts = 0;
      startPolling();
      return;
    }
  } catch (err) {
    if (sampled || err.message !== lastReconnectError) {
      recordIncident('reconnect-failed', 'warning', `Serial reconnect attempt ${reconnectAttempts} failed: ${err.message}`, {
        ...errorDetails(err),
        visibility: pageVisibility(),
        port: portDescription(port)
      });
    }
    lastReconnectError = err.message;
    await releasePort();
  }
  // After several failed attempts the re-enumerated device may not be re-offered by the
  // browser (a power-cycle can require re-granting the port). Nudge the user once.
  if (reconnectAttempts === 5) {
    store.log('warning', 'Auto-reconnect is still trying. If the controller was power-cycled, click Connect to re-grant the USB port.');
  }
  if (autoReconnect) scheduleReconnect(nextReconnectDelayMs(reconnectAttempts));
}

/* ---------- In-page link (fallback) ---------- */

async function connectInPage() {
  if (store.connection === 'CONNECTED' || store.connection === 'CONNECTING') return;

  autoReconnect = true;
  cancelReconnect();
  store.setConnection('CONNECTING');
  store.log('info', 'Requesting serial port...');
  recordIncident('serial-request', 'info', 'Operator requested a serial connection.', { visibility: pageVisibility() });

  try {
    port = await navigator.serial.requestPort({
      filters: [{ usbVendorId: ARDUINO_VENDOR_ID }]
    });
    recordIncident('serial-port-selected', 'info', 'A serial device was selected.', { port: portDescription(port) });

    await port.open({ baudRate: BAUD_RATE });
    writer = port.writable.getWriter();

    store.setConnection('CONNECTED');
    store.log('info', `Connected at ${BAUD_RATE} baud`);
    recordIncident('serial-connected', 'info', `Serial port opened at ${BAUD_RATE} baud.`, { port: portDescription(port) });

    parser.reset(); // reset parser buffer on new connection
    startReadLoop();
    startPolling();

    attachDisconnectListener();

  } catch (err) {
    console.error('[serial] Connect error:', err);
    store.log('error', `Connection failed: ${err.message}`);
    recordIncident('serial-connect-failed', 'error', `Serial connection failed: ${err.message}`, {
      ...errorDetails(err),
      port: portDescription(port),
      visibility: pageVisibility()
    });
    store.setConnection('DISCONNECTED');
    port = null;
  }
}

async function disconnectInPage(reason = 'manual') {
  recordIncident('serial-disconnect', reason === 'manual' ? 'info' : 'warning', `Serial disconnect cleanup started (${reason}).`, {
    reason,
    connection: store.connection,
    visibility: pageVisibility(),
    port: portDescription(port)
  });
  stopPolling();
  await releasePort();
  parser.reset();

  if (reason === 'manual') {
    autoReconnect = false;
    cancelReconnect();
  }

  if (shouldAutoReconnect(reason, autoReconnect)) {
    store.emit('disconnect-reason', reason);
    beginAutoReconnect();
    return;
  }

  cancelReconnect();
  if (store.connection !== 'DISCONNECTED') {
    store.emit('disconnect-reason', reason);
    store.setConnection('DISCONNECTED');
    store.log('info', 'Disconnected');
  }
}

async function sendInPage(jsonStr) {
  if (!writer || store.connection !== 'CONNECTED') {
    console.warn('[serial] Cannot send — not connected');
    return false;
  }
  try {
    const encoder = new TextEncoder();
    await writer.write(encoder.encode(jsonStr + '\n'));
    store.emit('command-sent', jsonStr);
    return true;
  } catch (err) {
    console.error('[serial] Send error:', err);
    store.log('error', `Send error: ${err.message}`);
    recordIncident('serial-write-error', 'error', `Serial write failed: ${err.message}`, errorDetails(err));
    return false;
  }
}

/* ---------- Background link (preferred) ---------- */

let linkMode = 'inpage';
let linkWorker = null;
let linkReady = null;
let nextRequestId = 1;
const pendingRequests = new Map();

function readFreezeStopMinutes() {
  try { return normalizeFreezeStopMinutes(globalThis.localStorage?.getItem(FREEZE_STOP_PREF_KEY)); }
  catch (_) { return normalizeFreezeStopMinutes(null); }
}

export function getFreezeStopMinutes() { return readFreezeStopMinutes(); }

export function setFreezeStopMinutes(minutes) {
  const value = normalizeFreezeStopMinutes(minutes);
  try { globalThis.localStorage?.setItem(FREEZE_STOP_PREF_KEY, String(value)); } catch (_) { /* non-persistent browser */ }
  linkWorker?.postMessage({ type: 'config', freezeStopMs: value * 60_000 });
  store.log('info', value ? `Frozen-screen stop set to ${value} min` : 'Frozen-screen stop disabled');
  return value;
}

export function getLinkMode() { return linkMode; }

/* Fluid temperature control runs in the background link; settings persist in this browser. */
export function getTempControlConfig() {
  try { return normalizeTempControlConfig(JSON.parse(globalThis.localStorage?.getItem(TEMP_CONTROL_KEY) || '{}')); }
  catch (_) { return normalizeTempControlConfig({}); }
}

export function setTempControlConfig(config) {
  const normalized = normalizeTempControlConfig(config);
  try { globalThis.localStorage?.setItem(TEMP_CONTROL_KEY, JSON.stringify(normalized)); } catch (_) { /* non-persistent browser */ }
  linkWorker?.postMessage({ type: 'temp-control', config: normalized });
  return normalized;
}

/** Start the background link once; resolves true if it can run Web Serial. */
function startLinkWorker() {
  if (linkReady) return linkReady;
  linkReady = new Promise(resolve => {
    if (typeof window === 'undefined' || typeof Worker === 'undefined' || !('serial' in navigator)) { resolve(false); return; }
    let worker;
    try {
      // Carry the page build's ?v= cache-buster so the worker never mixes with stale modules.
      const url = new URL('./serial-worker.js', import.meta.url);
      url.search = new URL(import.meta.url).search;
      worker = new Worker(url, { type: 'module' });
    } catch (_) { resolve(false); return; }
    const timer = setTimeout(() => { worker.terminate(); resolve(false); }, 5000);
    const onFailure = () => { clearTimeout(timer); worker.terminate(); resolve(false); };
    worker.addEventListener('error', onFailure, { once: true });
    worker.addEventListener('message', function onReady(event) {
      if (event.data?.type !== 'ready') return;
      clearTimeout(timer);
      worker.removeEventListener('message', onReady);
      worker.removeEventListener('error', onFailure);
      if (!event.data.serial) { worker.terminate(); resolve(false); return; }
      linkWorker = worker;
      worker.addEventListener('message', handleLinkMessage);
      worker.addEventListener('error', event => {
        recordIncident('link-worker-error', 'error', `Background serial link error: ${event.message || 'unknown'}`, { visibility: pageVisibility() });
      });
      worker.postMessage({ type: 'config', freezeStopMs: readFreezeStopMinutes() * 60_000 });
      worker.postMessage({ type: 'poll-interval', ms: pollIntervalMs });
      worker.postMessage({ type: 'temp-control', config: getTempControlConfig() });
      resolve(true);
    });
  });
  return linkReady;
}

function handleLinkMessage(event) {
  const message = event.data || {};
  switch (message.type) {
    case 'ping':
      linkWorker?.postMessage({ type: 'pong', at: message.at });
      break;
    case 'frames':
      for (const frame of message.frames || []) store.setData(frame);
      break;
    case 'state':
      store.setConnection(message.connection);
      break;
    case 'log':
      store.log(message.level, message.message);
      break;
    case 'incident':
      recordIncident(message.kind, message.severity, message.message, { ...message.details, visibility: pageVisibility() });
      break;
    case 'command-sent':
      store.emit('command-sent', message.json);
      break;
    case 'disconnect-reason':
      store.emit('disconnect-reason', message.reason);
      break;
    case 'temp-control-status':
      store.emit('temp-control', message.status);
      break;
    case 'opened':
    case 'closed':
    case 'write-result': {
      const pending = pendingRequests.get(message.id);
      if (pending) { pendingRequests.delete(message.id); clearTimeout(pending.timer); pending.resolve(message); }
      break;
    }
    default:
      break;
  }
}

function requestLink(payload, timeoutMs) {
  return new Promise(resolve => {
    const id = nextRequestId++;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve({ ok: false, error: 'background link did not answer', timedOut: true });
    }, timeoutMs);
    pendingRequests.set(id, { resolve, timer });
    linkWorker.postMessage({ ...payload, id });
  });
}

/* ---------- Public API ---------- */

export async function connect() {
  if (store.connection === 'CONNECTED' || store.connection === 'CONNECTING') return;
  const useWorker = await startLinkWorker();
  if (!useWorker) { linkMode = 'inpage'; return connectInPage(); }
  linkMode = 'worker';

  store.setConnection('CONNECTING');
  store.log('info', 'Requesting serial port...');
  recordIncident('serial-request', 'info', 'Operator requested a serial connection.', { visibility: pageVisibility(), link: 'background' });

  let picked;
  try {
    // The device picker needs the operator's click, so it runs here; the background link opens it.
    picked = await navigator.serial.requestPort({ filters: [{ usbVendorId: ARDUINO_VENDOR_ID }] });
    recordIncident('serial-port-selected', 'info', 'A serial device was selected.', { port: portDescription(picked) });
  } catch (err) {
    console.error('[serial] Connect error:', err);
    store.log('error', `Connection failed: ${err.message}`);
    recordIncident('serial-connect-failed', 'error', `Serial connection failed: ${err.message}`, { ...errorDetails(err), visibility: pageVisibility() });
    store.setConnection('DISCONNECTED');
    return;
  }

  const result = await requestLink({ type: 'open', info: picked.getInfo?.() || {} }, 20_000);
  if (result.ok) setAutoConnect(true);
  if (!result.ok) {
    store.log('error', `Connection failed: ${result.error}`);
    recordIncident('serial-connect-failed', 'error', `Serial connection failed: ${result.error}`, {
      errorName: result.errorName || 'Error', errorMessage: result.error, port: portDescription(picked), visibility: pageVisibility()
    });
    if (store.connection !== 'DISCONNECTED') store.setConnection('DISCONNECTED');
  }
}

function setAutoConnect(on) {
  try { globalThis.localStorage?.setItem(AUTO_CONNECT_KEY, on ? '1' : '0'); } catch (_) { /* non-persistent browser */ }
}

/**
 * Reopen the controller the operator already allowed, without a click, right after the page loads.
 * R17 stops Run after 45 s without a message from the GUI (Do_Handshake), so a reload or a GUI
 * update must not leave the link closed until someone clicks Connect (2026-12-17 20:30).
 */
export async function autoConnectOnLoad() {
  let wanted = true;
  try { wanted = globalThis.localStorage?.getItem(AUTO_CONNECT_KEY) !== '0'; } catch (_) { /* default on */ }
  if (!wanted || store.connection !== 'DISCONNECTED' || typeof navigator === 'undefined' || !navigator.serial) return false;
  const target = pickAutoConnectPort(await navigator.serial.getPorts());
  if (!target) return false;
  // shortcut: background link only; the in-page fallback still needs a Connect click.
  if (!await startLinkWorker()) return false;
  linkMode = 'worker';
  store.setConnection('CONNECTING');
  store.log('info', 'Reconnecting automatically to the controller allowed earlier?');
  recordIncident('serial-auto-connect', 'info', 'Page loaded: reopening the previously allowed controller without a click.', { port: portDescription(target), visibility: pageVisibility() });
  const result = await requestLink({ type: 'open', info: target.getInfo?.() || {} }, 20_000);
  if (!result.ok) {
    store.log('warning', `Automatic reconnect failed: ${result.error}. Click Connect.`);
    recordIncident('serial-connect-failed', 'error', `Automatic reconnect failed: ${result.error}`, { errorMessage: result.error, visibility: pageVisibility() });
    if (store.connection !== 'DISCONNECTED') store.setConnection('DISCONNECTED');
  }
  return !!result.ok;
}

export async function disconnect(reason = 'manual') {
  if (reason === 'manual') setAutoConnect(false); // the operator chose to disconnect: stay disconnected after a reload
  if (linkMode === 'worker' && linkWorker) {
    await requestLink({ type: 'close', reason }, 15_000);
    return;
  }
  return disconnectInPage(reason);
}

/**
 * Send a JSON string to the firmware.
 * Appends newline terminator automatically.
 */
export async function send(jsonStr) {
  if (store.simulationActive) return handleSimulatedCommand(jsonStr);
  if (linkMode === 'worker' && linkWorker) {
    if (store.connection !== 'CONNECTED') {
      console.warn('[serial] Cannot send — not connected');
      return false;
    }
    const result = await requestLink({ type: 'write', json: jsonStr }, 5000);
    return !!result.ok;
  }
  return sendInPage(jsonStr);
}

// Start the background link early so it is ready before the operator clicks Connect
// (the device picker must run within the click's short user-activation window).
if (typeof window !== 'undefined') void startLinkWorker();

/** Check if Web Serial API is available */
export function isSerialSupported() {
  return 'serial' in navigator;
}

export function getPollIntervalMs() {
  return pollIntervalMs;
}

export function getNominalPollIntervalMs() {
  return NOMINAL_POLL_INTERVAL_MS;
}

export function setPollIntervalMs(ms) {
  const next = clampPollInterval(ms, pollIntervalMs);
  if (next === pollIntervalMs) return pollIntervalMs;
  pollIntervalMs = next;
  if (linkMode === 'worker') linkWorker?.postMessage({ type: 'poll-interval', ms: pollIntervalMs });
  else if (store.connection === 'CONNECTED') startPolling();
  store.log('info', `Data polling interval set to ${pollIntervalMs} ms`);
  return pollIntervalMs;
}

// Cleanup on page unload
// Reconnect immediately when a previously-granted device re-appears on the USB bus.
if (typeof navigator !== 'undefined' && navigator.serial?.addEventListener) {
  navigator.serial.addEventListener('connect', event => {
    if (linkMode === 'worker') return; // the background link watches the bus itself
    recordIncident('usb-connected', 'info', 'The browser reported that a serial USB device appeared.', {
      port: portDescription(event.target),
      connection: store.connection,
      visibility: pageVisibility()
    });
    if (store.connection === 'RECONNECTING' && autoReconnect) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      tryReconnect();
    }
  });
}

function portDescription(target) {
  if (!target) return 'none';
  try {
    const info = target.getInfo?.() || {};
    const vid = Number.isFinite(info.usbVendorId) ? `0x${info.usbVendorId.toString(16).padStart(4, '0')}` : 'unknown';
    const pid = Number.isFinite(info.usbProductId) ? `0x${info.usbProductId.toString(16).padStart(4, '0')}` : 'unknown';
    return `VID ${vid}, PID ${pid}, attached ${typeof target.connected === 'boolean' ? target.connected : 'unknown'}`;
  } catch (_) { return 'unavailable'; }
}

function errorDetails(error) {
  return { errorName: error?.name || 'Error', errorMessage: error?.message || String(error || 'unknown') };
}

function pageVisibility() { return typeof document !== 'undefined' ? document.visibilityState : 'unknown'; }

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (linkMode === 'worker') { linkWorker?.postMessage({ type: 'close', reason: 'manual' }); return; }
    autoReconnect = false;
    cancelReconnect();
    readLoopActive = false;
    stopPolling();
    try { port?.close(); } catch (_) { /* ignore */ }
  });
}

/* Transport interface implementation for the Web Serial path (see js/transport.js). */
export const SerialTransport = {
  id: 'serial',
  connect, disconnect, send,
  isSupported: isSerialSupported,
  getPollIntervalMs, getNominalPollIntervalMs, setPollIntervalMs,
};
