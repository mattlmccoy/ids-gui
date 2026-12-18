/* ===== printer-link.js — Live IDS readings and controls for the VPI printer console =====
   VPI (https://mattlmccoy.github.io/vention-printer-interface/) is served from the same origin as
   this GUI and runs in the same RFAM Suite Chrome profile, so the two tabs talk over a
   BroadcastChannel: no server, no network. This tab stays the only thing connected to the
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

export const LINK_CHANNEL = 'ids-printer-link';
export const LINK_VERSION = 1;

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

const isLive = () => store.connection === 'CONNECTED' || store.simulationActive;

export function isConsoleControlAllowed() { return controlAllowed; }
export function getConsoleLinkState() { return { controlAllowed, lastConsoleSeenAt, lastResult }; }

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
  if (typeof BroadcastChannel === 'undefined') return;
  execute = executor;
  if (tempControlState) getTempControl = tempControlState;
  channel = new BroadcastChannel(LINK_CHANNEL);
  channel.onmessage = event => { void handleMessage(event.data); };
  store.on('data', () => publish(false));
  store.on('connection', () => {
    if (!isLive() && controlAllowed) setConsoleControlAllowed(false);
    publish(true);
  });
  window.addEventListener('beforeunload', () => {
    channel?.postMessage({ v: LINK_VERSION, type: 'status', at: Date.now(), connection: 'CLOSED' });
  }, { once: true });
}

function publish(force) {
  if (!channel) return;
  const now = Date.now();
  if (!force && now - lastPublishAt < 1000) return;
  // Only the tab that owns the controller speaks, so a second IDS tab can't contradict it.
  if (!isLive() && !force) return;
  lastPublishAt = now;
  channel.postMessage(buildIdsSnapshot(store.data || {}, {
    connection: store.simulationActive ? 'SIMULATION' : store.connection,
    simulation: !!store.simulationActive,
    controlAllowed,
    tempControl: getTempControl(),
    alarm: relayAlarmStatus(store.alarmRaw || '')
  }));
}

async function handleMessage(message) {
  if (!message || message.v !== LINK_VERSION) return;
  lastConsoleSeenAt = Date.now();
  if (message.type === 'hello') { if (isLive()) publish(true); return; }
  if (message.type !== 'command') return;
  if (!isLive()) return; // a disconnected IDS tab stays silent; the connected one answers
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
  channel.postMessage({ v: LINK_VERSION, type: 'ack', id: String(message.id || ''), ok: !!result.ok, message: result.message });
  store.emit('printer-link', getConsoleLinkState());
  publish(true);
}
