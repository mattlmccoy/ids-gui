import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeaterLog, analyzeRelay, unpromptedSetpointChanges, sensorMovement, readTemperature } from '../js/heater-check.js';

/** Bang-bang heater on the main thermocouple, the behavior decoded from R17. */
function simulateMainHeaterLoop(log, { heaterSetpoint = 60, fluidSetpoint = 35, seconds = 400 } = {}) {
  let main = 25;
  let fluid = 22;
  let ssr = 0;
  for (let s = 0; s < seconds; s++) {
    ssr = main < heaterSetpoint ? 1 : 0;
    main += ssr ? 1.5 : -0.8;
    fluid += (main - fluid) * 0.01;
    log.ingest({
      Run_MODE: '1', MainHeaterSSR_STATE: String(ssr), AUXHeaterSSR_STATE: '0',
      MainHeaterTemperature_STATE: main.toFixed(1), FluidTemperature_STATE: fluid.toFixed(1), AUXHeaterTemperature_STATE: '999',
      HeaterTemperature_SETPOINT: String(heaterSetpoint), Temperature_SETPOINT: String(fluidSetpoint), TemperatureMAX_SETPOINT: '80'
    }, s * 1000);
  }
}

test('identifies the main heater thermocouple as what the main relay follows', () => {
  const log = createHeaterLog();
  simulateMainHeaterLoop(log);
  const result = analyzeRelay(log.snapshot().relayEvents, 'MainHeaterSSR_STATE');
  assert.equal(result.verdict, 'identified');
  assert.equal(result.best.key, 'MainHeaterTemperature_STATE');
  const fluid = result.candidates.find(candidate => candidate.key === 'FluidTemperature_STATE');
  assert.ok(fluid.ratio < result.best.ratio, 'fluid sensor should explain the switching worse');
  // The aux thermocouple reads 999 (unplugged) and is never usable evidence.
  assert.equal(result.candidates.find(candidate => candidate.key === 'AUXHeaterTemperature_STATE').usable, 0);
});

test('a relay that never switches is reported, not guessed', () => {
  const log = createHeaterLog();
  simulateMainHeaterLoop(log, { seconds: 120 });
  const aux = analyzeRelay(log.snapshot().relayEvents, 'AUXHeaterSSR_STATE');
  assert.equal(aux.verdict, 'no-switching');
  assert.equal(aux.best, null);
});

test('switches caused by Run stopping are not counted as control decisions', () => {
  const log = createHeaterLog();
  log.ingest({ Run_MODE: '1', MainHeaterSSR_STATE: '1', MainHeaterTemperature_STATE: '30', HeaterTemperature_SETPOINT: '60' }, 0);
  log.ingest({ Run_MODE: '0', MainHeaterSSR_STATE: '0', MainHeaterTemperature_STATE: '30', HeaterTemperature_SETPOINT: '60' }, 1000);
  const result = analyzeRelay(log.snapshot().relayEvents, 'MainHeaterSSR_STATE');
  assert.equal(result.switches, 1);
  assert.equal(result.runStops, 1);
  assert.equal(result.candidates.find(c => c.key === 'MainHeaterTemperature_STATE').usable, 0);
});

test('heater-setpoint changes are split into GUI-commanded and unprompted (possible fluid outer loop)', () => {
  const log = createHeaterLog();
  log.ingest({ Run_MODE: '1', HeaterTemperature_SETPOINT: '50' }, 0);
  log.noteCommand('{"HeaterTemperature_SETPOINT":"55"}', 1000);
  log.ingest({ HeaterTemperature_SETPOINT: '55' }, 2000);
  log.ingest({ HeaterTemperature_SETPOINT: '58', FluidTemperature_STATE: '30', Temperature_SETPOINT: '35' }, 60_000);
  const changes = log.snapshot().setpointChanges;
  assert.equal(changes.length, 2);
  assert.equal(changes[0].explainedBy, 'gui-command');
  const unprompted = unpromptedSetpointChanges(changes);
  assert.equal(unprompted.length, 1);
  assert.deepEqual([unprompted[0].from, unprompted[0].to], [55, 58]);
});

test('sensor movement points at the warmed sensor and flags a newly unplugged one', () => {
  const baseline = { FluidTemperature_STATE: '22.0', MainHeaterTemperature_STATE: '23.0', AUXHeaterTemperature_STATE: '22.5' };
  const warmed = { FluidTemperature_STATE: '22.2', MainHeaterTemperature_STATE: '29.5', AUXHeaterTemperature_STATE: '999' };
  const result = sensorMovement(baseline, warmed);
  assert.equal(result.largest.key, 'MainHeaterTemperature_STATE');
  assert.equal(result.faults.map(row => row.key).join(), 'AUXHeaterTemperature_STATE');
  assert.deepEqual(readTemperature('999'), { value: null, fault: true });
});

test('also recognizes a relay that follows the fluid sensor (e.g. after a firmware change)', () => {
  const log = createHeaterLog();
  let fluid = 20;
  for (let s = 0; s < 600; s++) {
    const ssr = fluid < 35 ? 1 : 0;
    fluid += ssr ? 0.4 : -0.25;
    log.ingest({
      Run_MODE: '1', MainHeaterSSR_STATE: String(ssr), MainHeaterTemperature_STATE: (fluid + 25).toFixed(1),
      FluidTemperature_STATE: fluid.toFixed(2), HeaterTemperature_SETPOINT: '45', Temperature_SETPOINT: '35', TemperatureMAX_SETPOINT: '80'
    }, s * 1000);
  }
  const result = analyzeRelay(log.snapshot().relayEvents, 'MainHeaterSSR_STATE');
  assert.equal(result.verdict, 'identified');
  assert.equal(result.best.key, 'FluidTemperature_STATE');
});

test('diagnosis follows disassembled R17: HTC blocks only the main relay; fluid source comes from the SETUP flags', async () => {
  const { heaterDiagnosis } = await import('../js/heater-check.js');
  const htc = heaterDiagnosis({ MainHeaterTemperature_STATE: '999', AUXHeaterTemperature_STATE: '41', FluidTemperature_STATE: '28', FluidThermistor_SETUP: '1', FluidThermocouple_SETUP: '0' });
  assert.match(htc[0].text, /HTC/);
  assert.match(htc[0].text, /does not block the aux heater/);
  assert.match(htc[1].text, /from the thermistor/);
  const tcWins = heaterDiagnosis({ MainHeaterTemperature_STATE: '999', AUXHeaterTemperature_STATE: '41', FluidTemperature_STATE: '28', FluidThermistor_SETUP: '1', FluidThermocouple_SETUP: '1' });
  assert.match(tcWins[1].text, /instead of the thermistor after the printheads/);
  assert.equal(tcWins[1].level, 'warning');
  const auxDead = heaterDiagnosis({ MainHeaterTemperature_STATE: '50', AUXHeaterTemperature_STATE: '999', FluidTemperature_STATE: '28' });
  assert.match(auxDead[0].text, /aux heater stays OFF/);
  assert.deepEqual(heaterDiagnosis({ MainHeaterTemperature_STATE: '55', AUXHeaterTemperature_STATE: '40', FluidTemperature_STATE: '30' }), []);
});
