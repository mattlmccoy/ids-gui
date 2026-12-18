import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIdsSnapshot, parseConsoleRequest, CONSOLE_COMMANDS, bridgeUrl, DEFAULT_BRIDGE_URL } from '../js/printer-link.js';

test('snapshot is compact, read-only data with 999 and missing values as null', () => {
  const snap = buildIdsSnapshot({
    Run_MODE: '1', FluidTemperature_STATE: '24.6', AUXHeaterTemperature_STATE: '999', Vacuum_STATE: '24.0', Vacuum_SETPOINT: '28',
    WeirFloat_STATE: '1', InputPump_STATE: '0', AUXHeaterSSR_STATE: '1'
  }, { connection: 'CONNECTED', controlAllowed: true, tempControl: { enabled: true, targetC: 30, maxC: 40, kp: 3 }, alarm: 'RUN-NO_ERROR' });
  assert.equal(snap.type, 'status');
  assert.equal(snap.v, 1);
  assert.deepEqual([snap.run, snap.fluidC, snap.auxC, snap.vacuum, snap.vacuumSetpoint, snap.weir, snap.weirOvf, snap.inputPump, snap.auxRelay], [1, 24.6, null, 24, 28, 1, null, 0, 1]);
  assert.deepEqual(snap.tempControl, { enabled: true, targetC: 30, maxC: 40 });
  assert.equal(snap.controlAllowed, true);
});

test('console requests are validated with the same allowlist as the GUI', () => {
  assert.deepEqual(parseConsoleRequest({ type: 'command', id: 'a', command: 'set_vacuum', value: '28' }), { ok: true, id: 'a', command: 'set_vacuum', value: 28 });
  assert.match(parseConsoleRequest({ type: 'command', id: 'b', command: 'set_temperature', value: 95 }).error, /out of range 0-70/);
  assert.match(parseConsoleRequest({ type: 'command', id: 'c', command: 'set_max_heater', value: 'hot' }).error, /out of range/);
  assert.match(parseConsoleRequest({ type: 'command', id: 'd', command: 'reboot' }).error, /unknown command/);
  assert.equal(parseConsoleRequest({ type: 'command', command: 'run' }).error, 'missing id');
  assert.deepEqual(parseConsoleRequest({ type: 'command', id: 'e', command: 'stop_drain' }), { ok: true, id: 'e', command: 'stop_drain', value: null });
  assert.deepEqual(parseConsoleRequest({ type: 'command', id: 'f', command: 'temp_control', value: { enabled: true, targetC: '30' } }).value, { enabled: true, targetC: 30 });
  assert.match(parseConsoleRequest({ type: 'command', id: 'g', command: 'temp_control', value: {} }).error, /enabled/);
  assert.deepEqual(Object.keys(CONSOLE_COMMANDS).sort(), ['all_modes_off', 'run', 'set_flow', 'set_max_heater', 'set_temperature', 'set_vacuum', 'stop', 'stop_drain', 'temp_control']);
});

test('bridge address: the lab PC operator by default, a valid override otherwise', () => {
  const at = value => ({ getItem: () => value });
  assert.equal(DEFAULT_BRIDGE_URL, 'http://127.0.0.1:8020');
  assert.equal(bridgeUrl(at(null)), 'http://127.0.0.1:8020');
  assert.equal(bridgeUrl(at('http://192.168.1.20:8020/')), 'http://192.168.1.20:8020');
  assert.equal(bridgeUrl(at('javascript:alert(1)')), 'http://127.0.0.1:8020');
  assert.equal(bridgeUrl(at('http://host/path')), 'http://127.0.0.1:8020');
  assert.equal(bridgeUrl({ getItem: () => { throw new Error('blocked'); } }), 'http://127.0.0.1:8020');
});
