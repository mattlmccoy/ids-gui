/* ===== serial-worker.js — USB serial link on its own thread =====
   Owns the Web Serial port, the 1 s telemetry poll, the stale-telemetry watchdog and
   auto-reconnect, all off the page's main thread. If the page freezes (the plain grey screen),
   this thread keeps polling the controller, so the IDS no longer times out because the screen
   stalled. A freeze longer than the configured limit sends All Modes Off on purpose, because
   nobody can see alarms on a frozen screen. Started and driven by js/serial.js. */

import { shouldAutoReconnect, nextReconnectDelayMs, isTelemetryStale, STALE_TELEMETRY_MS, shouldRecordReconnectAttempt } from './serial-reconnect.js';
import { allModesOffCommands } from './mode-control.js';
import { createTempController, CONTROL_PERIOD_MS } from './temp-control.js';
import {
  ARDUINO_VENDOR_ID, BAUD_RATE, LINK_PROBE_TIMEOUT_MS, PAGE_PING_INTERVAL_MS,
  DEFAULT_FREEZE_STOP_MINUTES, createFrameParser, matchGrantedPort, assessPageResponsiveness
} from './serial-link.js';

const parser = createFrameParser();
const encoder = new TextEncoder();

let port = null;
let reader = null;
let writer = null;
let readLoopActive = false;
let readLoopPromise = null;
let connection = 'DISCONNECTED';
let preferredInfo = null;
let pollIntervalMs = 1000;
let pollTimer = null;
let staleWatchdogTimer = null;
let lastFrameAt = 0;
let frameWaiters = [];
let autoReconnect = true;
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastReconnectPortCount = null;
let lastReconnectError = '';

let lastPageReplyAt = Date.now();
let oldestUnansweredPingAt = null; // first ping sent since the page last answered
let unansweredPings = 0;
let pageFrozen = false;
let freezeStopSent = false;
let freezeStopMs = DEFAULT_FREEZE_STOP_MINUTES * 60_000;
let framesHeldWhileFrozen = 0;
let latestHeldFrame = null;
let latestData = {};        // merged telemetry, kept even while the page is frozen
let tempController = null;  // fluid temperature PI controller (js/temp-control.js) when enabled

const post = message => self.postMessage(message);
const log = (level, message) => post({ type: 'log', level, message });
const incident = (kind, severity, message, details = {}) => post({
  type: 'incident', kind, severity, message, details: { ...details, linkThread: 'background' }
});

function setConnection(state) {
  if (connection === state) return;
  connection = state;
  post({ type: 'state', connection: state });
}

/* ---------- Reading ---------- */

async function readLoop() {
  const decoder = new TextDecoder();
  while (readLoopActive && port?.readable) {
    try {
      reader = port.readable.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const { frames, overflowBytes } = parser.push(decoder.decode(value, { stream: true }));
        if (overflowBytes) log('warning', `Serial buffer overflow (${overflowBytes} bytes) — data discarded`);
        if (frames.length) onFrames(frames);
      }
    } catch (err) {
      if (readLoopActive) {
        log('error', `Serial read error: ${err.message}`);
        incident('serial-read-error', 'error', `Serial read failed: ${err.message}`, errorDetails(err));
        setConnection('ERROR');
      }
    } finally {
      try { reader?.releaseLock(); } catch (_) { /* ignore */ }
      reader = null;
    }
    if (readLoopActive) {
      log('warning', 'Serial stream ended — device may have disconnected');
      incident('serial-stream-ended', 'warning', 'Serial stream ended unexpectedly.', { port: portDescription(port) });
      // Not awaited: closeLink() waits for this loop to finish releasing the port.
      void closeLink('unexpected');
      break;
    }
  }
}

function onFrames(frames) {
  lastFrameAt = Date.now();
  for (const frame of frames) Object.assign(latestData, frame);
  frameWaiters.splice(0).forEach(resolve => resolve(true));
  if (pageFrozen) {
    // Don't pile thousands of frames into a frozen page's message queue; hand over the latest
    // one when it recovers.
    latestHeldFrame = frames.at(-1);
    framesHeldWhileFrozen += frames.length;
    return;
  }
  post({ type: 'frames', frames });
}

/* ---------- Writing ---------- */

async function writeRaw(json) {
  if (!writer) throw new Error('no writer');
  await writer.write(encoder.encode(json + '\n'));
}

async function handleWrite(id, json) {
  if (!writer || connection !== 'CONNECTED') {
    post({ type: 'write-result', id, ok: false });
    return;
  }
  try {
    await writeRaw(json);
    post({ type: 'command-sent', json });
    post({ type: 'write-result', id, ok: true });
  } catch (err) {
    log('error', `Send error: ${err.message}`);
    incident('serial-write-error', 'error', `Serial write failed: ${err.message}`, errorDetails(err));
    post({ type: 'write-result', id, ok: false });
  }
}

/* ---------- Polling ---------- */

async function pollOnce() {
  if (connection !== 'CONNECTED' || !writer) return;
  try {
    await writeRaw('{"GET":"ALL"}');
    if (!pageFrozen) post({ type: 'command-sent', json: '{"GET":"ALL"}' });
  } catch (err) {
    log('error', `Send error: ${err.message}`);
    incident('serial-write-error', 'error', `Serial write failed: ${err.message}`, errorDetails(err));
  }
}

function startPolling() {
  stopPolling();
  lastFrameAt = Date.now(); // reset the stale clock so the watchdog doesn't fire before the first frame
  void pollOnce();
  pollTimer = setInterval(pollOnce, pollIntervalMs);
  staleWatchdogTimer = setInterval(() => {
    if (connection === 'CONNECTED' && isTelemetryStale(lastFrameAt, Date.now(), STALE_TELEMETRY_MS)) {
      log('warning', 'No telemetry for 8 s — controller may have reset; reconnecting…');
      incident('telemetry-stale', 'warning', 'No valid telemetry frame arrived for 8 seconds; reconnect requested.', {
        lastFrameAgeMs: Date.now() - lastFrameAt,
        port: portDescription(port)
      });
      void closeLink('unexpected');
    }
  }, 2000);
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (staleWatchdogTimer) { clearInterval(staleWatchdogTimer); staleWatchdogTimer = null; }
}

/* ---------- Port lifecycle ---------- */

function attachDisconnectListener(target) {
  if (!target || target.__idsDisconnectBound) return;
  target.__idsDisconnectBound = true;
  target.addEventListener('disconnect', () => {
    if (target !== port) return;
    log('warning', 'USB device disconnected');
    incident('usb-disconnected', 'error', 'The browser reported that the USB serial device was physically/logically disconnected.', {
      port: portDescription(target)
    });
    void closeLink('unexpected');
  });
}

async function attachPort(target) {
  port = target;
  await port.open({ baudRate: BAUD_RATE });
  writer = port.writable.getWriter();
  parser.reset();
  attachDisconnectListener(port);
  readLoopActive = true;
  readLoopPromise = readLoop().catch(err => log('error', `Serial read loop exited: ${err.message}`));
}

/** Cancel the reader, let the read loop release its lock, then close — in that order. */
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

function probeLink(timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      frameWaiters = frameWaiters.filter(waiter => waiter !== finish);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    frameWaiters.push(finish);
    writeRaw('{"GET":"ALL"}').catch(() => finish(false));
  });
}

async function openLink(info) {
  autoReconnect = true;
  cancelReconnect();
  stopPolling();
  await releasePort();
  preferredInfo = info || null;
  try {
    const ports = await navigator.serial.getPorts();
    const target = matchGrantedPort(ports, preferredInfo, ARDUINO_VENDOR_ID);
    if (!target) throw new Error('The selected USB device is not available to the background link.');
    await attachPort(target);
    setConnection('CONNECTED');
    log('info', `Connected at ${BAUD_RATE} baud (background link)`);
    incident('serial-connected', 'info', `Serial port opened at ${BAUD_RATE} baud on the background link.`, { port: portDescription(port) });
    startPolling();
    return { ok: true };
  } catch (err) {
    await releasePort();
    return { ok: false, error: err.message, errorName: err.name || 'Error' };
  }
}

async function closeLink(reason = 'manual') {
  incident('serial-disconnect', reason === 'manual' ? 'info' : 'warning', `Serial disconnect cleanup started (${reason}).`, {
    reason, connection, port: portDescription(port)
  });
  stopPolling();
  await releasePort();
  parser.reset();

  if (reason === 'manual') {
    autoReconnect = false;
    cancelReconnect();
  }
  if (shouldAutoReconnect(reason, autoReconnect)) {
    post({ type: 'disconnect-reason', reason });
    beginAutoReconnect();
    return;
  }
  cancelReconnect();
  if (connection !== 'DISCONNECTED') {
    post({ type: 'disconnect-reason', reason });
    setConnection('DISCONNECTED');
    log('info', 'Disconnected');
  }
}

/* ---------- Auto-reconnect ---------- */

function cancelReconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectAttempts = 0;
  lastReconnectPortCount = null;
  lastReconnectError = '';
}

function beginAutoReconnect() {
  if (connection !== 'RECONNECTING') {
    setConnection('RECONNECTING');
    log('info', 'Controller lost — attempting to reconnect (telemetry only)…');
    incident('reconnect-started', 'warning', 'Automatic serial reconnection started.');
  }
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(tryReconnect, nextReconnectDelayMs(reconnectAttempts));
}

async function tryReconnect() {
  reconnectTimer = null;
  if (!autoReconnect) { cancelReconnect(); return; }
  reconnectAttempts += 1;
  const sampled = shouldRecordReconnectAttempt(reconnectAttempts);
  if (sampled) incident('reconnect-attempt', 'info', `Serial reconnect attempt ${reconnectAttempts}.`);
  try {
    const ports = await navigator.serial.getPorts();
    const target = matchGrantedPort(ports, preferredInfo, ARDUINO_VENDOR_ID);
    if (sampled || ports.length !== lastReconnectPortCount) {
      incident('reconnect-ports', 'info', `Reconnect attempt ${reconnectAttempts} can see ${ports.length} previously authorized serial port(s).`, {
        portCount: ports.length, selectedPort: portDescription(target)
      });
    }
    lastReconnectPortCount = ports.length;
    if (target) {
      await attachPort(target);
      // Only claim CONNECTED once the controller actually answers.
      const alive = await probeLink(LINK_PROBE_TIMEOUT_MS);
      if (!alive) throw new Error('port reopened but the controller did not respond');
      setConnection('CONNECTED');
      log('info', `Reconnected at ${BAUD_RATE} baud (attempt ${reconnectAttempts})`);
      incident('reconnect-success', 'info', `Serial reconnection succeeded on attempt ${reconnectAttempts}.`, { port: portDescription(port) });
      reconnectAttempts = 0;
      lastReconnectPortCount = null;
      lastReconnectError = '';
      startPolling();
      return;
    }
  } catch (err) {
    if (sampled || err.message !== lastReconnectError) {
      incident('reconnect-failed', 'warning', `Serial reconnect attempt ${reconnectAttempts} failed: ${err.message}`, {
        ...errorDetails(err), port: portDescription(port)
      });
    }
    lastReconnectError = err.message;
    await releasePort();
  }
  if (reconnectAttempts === 5) {
    log('warning', 'Auto-reconnect is still trying. If the controller was power-cycled, click Connect to re-grant the USB port.');
  }
  if (autoReconnect) reconnectTimer = setTimeout(tryReconnect, nextReconnectDelayMs(reconnectAttempts));
}

if (navigator.serial?.addEventListener) {
  navigator.serial.addEventListener('connect', event => {
    incident('usb-connected', 'info', 'The browser reported that a serial USB device appeared.', {
      port: portDescription(event.target), connection
    });
    if (connection === 'RECONNECTING' && autoReconnect) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      void tryReconnect();
    }
  });
}

/* ---------- Frozen-screen watch ---------- */

setInterval(() => {
  const now = Date.now();
  const status = assessPageResponsiveness({
    oldestUnansweredPingAt, unansweredPings, now,
    connected: connection === 'CONNECTED',
    stopAlreadySent: freezeStopSent,
    stopAfterMs: freezeStopMs
  });
  if (status.frozen && !pageFrozen) {
    pageFrozen = true;
    incident('screen-frozen', 'warning', 'The IDS screen stopped responding; the background link keeps polling the controller.', {
      silentForMs: status.silentForMs, connection
    });
  }
  if (status.shouldStop) {
    freezeStopSent = true;
    void stopForFrozenScreen(status.silentForMs);
  }
  // Keep pinging even while the page looks frozen, so its first answer is always seen.
  post({ type: 'ping', at: now });
  if (oldestUnansweredPingAt === null) oldestUnansweredPingAt = now;
  unansweredPings += 1;
}, PAGE_PING_INTERVAL_MS);

async function stopForFrozenScreen(silentForMs) {
  if (connection !== 'CONNECTED' || !writer) return;
  const minutes = (silentForMs / 60_000).toFixed(1);
  incident('freeze-auto-stop', 'error', `The IDS screen was frozen for ${minutes} min; the background link sent All Modes Off.`, {
    silentForMs, freezeStopMs
  });
  log('error', `Screen frozen for ${minutes} min — sent All Modes Off so the machine is not left running unattended`);
  for (const command of allModesOffCommands()) {
    try {
      await writeRaw(command);
      post({ type: 'command-sent', json: command });
    } catch (err) {
      incident('serial-write-error', 'error', `All Modes Off write failed: ${err.message}`, errorDetails(err));
    }
  }
}

function notePageReply() {
  const now = Date.now();
  if (pageFrozen) {
    const frozenForMs = now - lastPageReplyAt;
    pageFrozen = false;
    incident('screen-recovered', 'warning', `The IDS screen responded again after ${(frozenForMs / 1000).toFixed(1)} s.`, {
      frozenForMs, framesHeldWhileFrozen, autoStopSent: freezeStopSent, connection
    });
    if (latestHeldFrame) post({ type: 'frames', frames: [latestHeldFrame] });
    latestHeldFrame = null;
    framesHeldWhileFrozen = 0;
    freezeStopSent = false;
  }
  lastPageReplyAt = now;
  oldestUnansweredPingAt = null;
  unansweredPings = 0;
}

/* ---------- Fluid temperature control ---------- */

async function sendCommands(commands) {
  for (const command of commands) {
    const json = JSON.stringify(command);
    try {
      await writeRaw(json);
      if (!pageFrozen) post({ type: 'command-sent', json });
    } catch (err) {
      incident('serial-write-error', 'error', `Temperature control write failed: ${err.message}`, errorDetails(err));
      return;
    }
  }
}

async function setTempControl(config) {
  const wasOn = !!tempController;
  if (config?.enabled) {
    tempController = createTempController(config);
    if (!wasOn) log('info', `Fluid temperature control ON: target ${tempController.config.targetC} °C, max heater ${tempController.config.maxC} °C`);
    return;
  }
  if (wasOn && connection === 'CONNECTED' && writer) await sendCommands(tempController.releaseCommands());
  if (wasOn) log('info', 'Fluid temperature control OFF: R17 controls the heater again');
  tempController = null;
}

setInterval(async () => {
  if (!tempController) return;
  if (connection !== 'CONNECTED' || !writer) {
    post({ type: 'temp-control-status', status: { state: 'idle', message: 'Waiting for the controller connection.', targetC: tempController.config.targetC, maxC: tempController.config.maxC } });
    return;
  }
  const { commands, status } = tempController.step(latestData, Date.now());
  await sendCommands(commands);
  if (!pageFrozen) post({ type: 'temp-control-status', status });
}, CONTROL_PERIOD_MS);

/* ---------- Messages from the page ---------- */

self.addEventListener('message', async event => {
  const message = event.data || {};
  notePageReply(); // any message from the page proves it is responsive
  switch (message.type) {
    case 'pong':
      break;
    case 'open':
      post({ type: 'opened', id: message.id, ...(await openLink(message.info)) });
      break;
    case 'close':
      await closeLink(message.reason || 'manual');
      post({ type: 'closed', id: message.id });
      break;
    case 'write':
      await handleWrite(message.id, message.json);
      break;
    case 'poll-interval':
      if (Number.isFinite(message.ms)) {
        pollIntervalMs = message.ms;
        if (connection === 'CONNECTED') startPolling();
      }
      break;
    case 'config':
      if (Number.isFinite(message.freezeStopMs)) freezeStopMs = Math.max(0, message.freezeStopMs);
      break;
    case 'temp-control':
      await setTempControl(message.config);
      break;
    default:
      break;
  }
});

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

post({ type: 'ready', serial: !!navigator.serial });
