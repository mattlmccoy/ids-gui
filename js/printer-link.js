/* ===== printer-link.js — Live IDS readings and controls for the VPI printer console =====
   Two paths to VPI, same protocol and the same command handling:
   - Bridge (the lab PC): RFAM Suite serves VPI from its local operator (http://127.0.0.1:8020), a
     different origin, so this tab POSTs its snapshot to the operator's /api/ids/bridge about once
     a second and runs the console commands that come back in the reply (acks go in the next post).
   - BroadcastChannel: when VPI is opened from GitHub Pages (same origin as this GUI).
   This tab stays the only thing connected to the
   controller. It publishes a snapshot once a second and executes console requests only while an
   operator has switched on "Allow printer console control" here. Every request is logged and
   answered (accepted/rejected). The switch turns itself off when this page loads or the controller
   connection drops, so a stale console can never drive a new session.

   Protocol (all messages { v: 1, type, ... }):
     IDS -> console  { type: 'status', ...snapshot }          ~1 Hz while connected, plus on change
     console -> IDS  { type: 'hello' }                          ask for a status now
     console -> IDS  { type: 'command', id, command, value }    see CONSOLE_COMMANDS
     IDS -> console  { type: 'ack', id, ok, message } */

import store from './state.js';
import { getFloatDisplayState } from './float-state.js';
import { relayAlarmStatus } from './heater-visibility.js';
import { validateCommandPayload } from './command-allowlist.js';
import { recordIncident } from './incident-log.js';
import { drainBody } from './utils.js';

export const LINK_CHANNEL = 'ids-printer-link';
export const LINK_VERSION = 1;
export const BRIDGE_URL_KEY = 'ids.printerBridgeUrl';
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8020';
const BRIDGE_PERIOD_MS = 1000;
const BRIDGE_RETRY_MS = 5000;
const BRIDGE_TIMEOUT_MS = 3000;

/** Console commands. Setpoints carry the controller key they map to. */
export const CONSOLE_COMMANDS = {
  run: { label: 'Run' },
  stop: { label: 'Stop Run' },
  stop_drain: { label: 'Stop & Drain' },
  all_modes_off: { label: 'All Modes Off' },
  set_vacuum: { label: 'Vacuum setpoint', key: 'Vacuum_SETPOINT' },
  set_flow: { label: 'Recirc drive', key: 'Flow_SETPOINT' },
  set_temperature: { label: 'Fluid temp target', key: 'Temperature_SETPOINT' },
  set_max_heater: { label: 'Max heater temp', key: 'TemperatureMAX_SETPOINT' },
  temp_control: { label: 'Fluid temperature control' }
};

const num = value => {
  const n = Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(n) || n === 999 ? null : n;
};
const bit = value => (Number(value) === 1 ? 1 : Number(value) === 0 ? 0 : null);

/** Compact, read-only snapshot for the console (pure, tested). */
export function buildIdsSnapshot(data = {}, { connection, simulation = false, controlAllowed = false, tempControl = null, alarm = '' } = {}) {
  return {
    v: LINK_VERSION,
    type: 'status',
    at: Date.now(),
    connection,
    simulation,
    controlAllowed,
    run: bit(data.Run_MODE),
    purge: bit(data.Purge_MODE),
    flush: bit(data.Flush_MODE),
    drain: bit(data.Drain_MODE),
    fluidC: num(data.FluidTemperature_STATE),
    auxC: num(data.AUXHeaterTemperature_STATE),
    auxRelay: bit(data.AUXHeaterSSR_STATE),
    vacuum: num(data.Vacuum_STATE),
    vacuumSetpoint: num(data.Vacuum_SETPOINT),
    flowSetpoint: num(data.Flow_SETPOINT),
    fluidTargetC: num(data.Temperature_SETPOINT),
    maxHeaterC: num(data.TemperatureMAX_SETPOINT),
    weir: data.WeirFloat_STATE === undefined ? null : getFloatDisplayState('WeirFloat_STATE', data.WeirFloat_STATE),
    weirOvf: data.WeirOverflowFloat_STATE === undefined ? null : getFloatDisplayState('WeirOverflowFloat_STATE', data.WeirOverflowFloat_STATE),
    inputPump: bit(data.InputPump_STATE),
    alarm: String(alarm || ''),
    tempControl: tempControl ? { enabled: !!tempControl.enabled, targetC: tempControl.targetC, maxC: tempControl.maxC } : null
  };
}

/** Validate a console request (pure, tested). Setpoints use the GUI's own command allowlist. */
export function parseConsoleRequest(message) {
  if (!message || message.type !== 'command') return { ok: false, error: 'not a command' };
  const id = String(message.id || '');
  if (!id) return { ok: false, error: 'missing id' };
  const def = CONSOLE_COMMANDS[message.command];
  if (!def) return { ok: false, id, error: `unknown command: ${message.command}` };
  if (def.key) {
    const check = validateCommandPayload(JSON.stringify({ [def.key]: String(message.value) }));
    if (!check.ok) return { ok: false, id, error: `${def.label}: ${check.error}` };
    return { ok: true, id, command: message.command, value: Number(check.value) };
  }
  if (message.command === 'temp_control') {
    const v = message.value || {};
    if (typeof v.enabled !== 'boolean') return { ok: false, id, error: 'temp_control needs { enabled: true|false }' };
    const value = { enabled: v.enabled };
    if (v.targetC !== undefined) value.targetC = Number(v.targetC);
    if (v.maxC !== undefined) value.maxC = Number(v.maxC);
    if ([value.targetC, value.maxC].some(n => n !== undefined && !Number.isFinite(n))) return { ok: false, id, error: 'temp_control target/max must be numbers' };
    return { ok: true, id, command: 'temp_control', value };
  }
  return { ok: true, id, command: message.command, value: null };
}

let channel = null;
let controlAllowed = false;
let execute = null;
let getTempControl = () => null;
let lastPublishAt = 0;
let lastConsoleSeenAt = 0;
let lastResult = null;
let bridgeTimer = null;
let bridgeAcks = [];
let bridge = { url: DEFAULT_BRIDGE_URL, ok: null, error: '', at: 0 };

const isLive = () => store.connection === 'CONNECTED' || store.simulationActive;

export function isConsoleControlAllowed() { return controlAllowed; }
export function getConsoleLinkState() { return { controlAllowed, lastConsoleSeenAt, lastResult, bridge: { ...bridge } }; }

/** The operator this tab reports to: localStorage override, else the lab PC's local VPI. */
export function bridgeUrl(storage = globalThis.localStorage) {
  let url = '';
  try { url = String(storage?.getItem(BRIDGE_URL_KEY) || '').trim().replace(/\/+$/, ''); } catch { /* storage blocked */ }
  return /^https?:\/\/[^\s/]+$/i.test(url) ? url : DEFAULT_BRIDGE_URL;
}

export function setConsoleControlAllowed(allowed) {
  const next = !!allowed && isLive();
  if (next === controlAllowed) return controlAllowed;
  controlAllowed = next;
  store.log(next ? 'warning' : 'info', next ? 'Printer console control ALLOWED from this screen' : 'Printer console control off');
  recordIncident('printer-console-control', next ? 'warning' : 'info', next ? 'Printer console control allowed.' : 'Printer console control turned off.', { connection: store.connection });
  store.emit('printer-link', getConsoleLinkState());
  publish(true);
  return controlAllowed;
}

/**
 * Start the link. `executor(command, value)` runs a validated command through the same paths as
 * the Operation buttons and resolves { ok, message }.
 */
export function initPrinterLink({ executor, tempControlState }) {
  execute = executor;
  if (tempControlState) getTempControl = tempControlState;
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(LINK_CHANNEL);
    channel.onmessage = event => { void handleMessage(event.data); };
  }
  store.on('data', () => publish(false));
  store.on('connection', () => {
    if (!isLive() && controlAllowed) setConsoleControlAllowed(false);
    publish(true);
  });
  window.addEventListener('beforeunload', () => {
    channel?.postMessage({ v: LINK_VERSION, type: 'status', at: Date.now(), connection: 'CLOSED' });
  }, { once: true });
  scheduleBridge(0);
}

function currentSnapshot() {
  return buildIdsSnapshot(store.data || {}, {
    connection: store.simulationActive ? 'SIMULATION' : store.connection,
    simulation: !!store.simulationActive,
    controlAllowed,
    tempControl: getTempControl(),
    alarm: relayAlarmStatus(store.alarmRaw || '')
  });
}

function scheduleBridge(ms) {
  clearTimeout(bridgeTimer);
  bridgeTimer = setTimeout(() => { void bridgeTick(); }, ms);
}

function setBridgeState(ok, error = '') {
  const changed = ok !== bridge.ok;
  bridge = { url: bridge.url, ok, error, at: Date.now() };
  if (!changed) return;
  store.log(ok ? 'info' : 'warning', ok ? `Printer console bridge linked (${bridge.url})` : `Printer console bridge not reachable at ${bridge.url}: ${error}`);
  store.emit('printer-link', getConsoleLinkState());
}

/** One exchange with the operator: snapshot + acks out, queued console commands back. */
async function bridgeTick() {
  // Only the tab that owns the controller reports, so a second IDS tab can't contradict it.
  if (!isLive() || typeof fetch !== 'function') { scheduleBridge(BRIDGE_PERIOD_MS * 2); return; }
  bridge.url = bridgeUrl();
  const acks = bridgeAcks.splice(0);
  let commands = [];
  try {
    const res = await fetch(`${bridge.url}/api/ids/bridge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VPI-Client': '1' },
      body: JSON.stringify({ status: currentSnapshot(), acks }),
      signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
      cache: 'no-store'
    });
    if (!res.ok) { await drainBody(res); throw new Error(`HTTP ${res.status}`); }
    commands = (await res.json())?.commands || [];
    setBridgeState(true);
  } catch (err) {
    bridgeAcks = [...acks, ...bridgeAcks].slice(-20); // resend next time
    setBridgeState(false, err?.name === 'TimeoutError' ? 'timed out' : (err?.message || String(err)));
    scheduleBridge(BRIDGE_RETRY_MS);
    return;
  }
  for (const c of commands) {
    const ack = await answerCommand({ v: LINK_VERSION, type: 'command', id: c.id, command: c.command, value: c.value });
    if (ack) bridgeAcks.push({ id: ack.id, ok: ack.ok, message: ack.message });
  }
  scheduleBridge(bridgeAcks.length ? 0 : BRIDGE_PERIOD_MS);
}

function publish(force) {
  if (!channel) return;
  const now = Date.now();
  if (!force && now - lastPublishAt < 1000) return;
  // Only the tab that owns the controller speaks, so a second IDS tab can't contradict it.
  if (!isLive() && !force) return;
  lastPublishAt = now;
  channel.postMessage(currentSnapshot());
}

async function handleMessage(message) {
  if (!message || message.v !== LINK_VERSION) return;
  lastConsoleSeenAt = Date.now();
  if (message.type === 'hello') { if (isLive()) publish(true); return; }
  const ack = await answerCommand(message);
  if (ack) channel.postMessage({ v: LINK_VERSION, type: 'ack', ...ack });
}

/** Validate, gate and run one console command (either path). Resolves { id, ok, message }, or
 *  null when this tab must stay silent (not connected: the connected tab answers). */
async function answerCommand(message) {
  if (!message || message.type !== 'command') return null;
  if (!isLive()) return null;
  lastConsoleSeenAt = Date.now();
  const request = parseConsoleRequest(message);
  const label = CONSOLE_COMMANDS[message.command]?.label || String(message.command);
  let result;
  if (!request.ok) result = { ok: false, message: request.error };
  else if (!controlAllowed) result = { ok: false, message: 'Printer console control is off. Switch on "Allow printer console control" on the IDS screen.' };
  else {
    try { result = await execute(request.command, request.value); }
    catch (err) { result = { ok: false, message: `Failed: ${err.message}` }; }
  }
  lastResult = { at: Date.now(), label, ...result };
  store.log(result.ok ? 'command' : 'warning', `Printer console ${label}: ${result.ok ? 'accepted' : 'rejected'} - ${result.message}`);
  recordIncident('printer-console-command', result.ok ? 'info' : 'warning', `Printer console ${label} ${result.ok ? 'accepted' : 'rejected'}: ${result.message}`, {
    command: String(message.command), value: typeof message.value === 'object' ? JSON.stringify(message.value) : String(message.value ?? ''), connection: store.connection
  });
  store.emit('printer-link', getConsoleLinkState());
  publish(true);
  return { id: String(message.id || ''), ok: !!result.ok, message: result.message };
}
