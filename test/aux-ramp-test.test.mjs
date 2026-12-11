import test from 'node:test';
import assert from 'node:assert/strict';
import { planAuxRamp, createRampMonitor } from '../js/aux-ramp-test.js';

const frame = (aux, relay, extra = {}) => ({
  Run_MODE: '1', AUXHeaterTemperature_STATE: String(aux), AUXHeaterSSR_STATE: String(relay),
  FluidTemperature_STATE: '20', HeaterTemperature_SETPOINT: '35', ...extra
});

test('plan pins the heater target at the limit and remembers what to restore', () => {
  const plan = planAuxRamp({ AUXHeaterTemperature_STATE: '21', FluidTemperature_STATE: '20', TemperatureMAX_SETPOINT: '60', Temperature_SETPOINT: '25', HeaterTemperature_SETPOINT: '30', Run_MODE: '0' }, 35);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.commands, [{ TemperatureMAX_SETPOINT: '35' }, { Temperature_SETPOINT: '35' }, { HeaterTemperature_SETPOINT: '35' }]);
  assert.deepEqual(plan.restore, { TemperatureMAX_SETPOINT: '60', Temperature_SETPOINT: '25', HeaterTemperature_SETPOINT: '30' });
  assert.equal(plan.runWasOn, false);
  assert.equal(planAuxRamp({ AUXHeaterTemperature_STATE: '21', FluidTemperature_STATE: '20' }, 85).commands[1].Temperature_SETPOINT, '70');
});

test('plan refuses to heat with a dead aux sensor or a limit too close to the reading', () => {
  assert.match(planAuxRamp({ AUXHeaterTemperature_STATE: '999', FluidTemperature_STATE: '20' }, 35).errors.join(), /only over-temperature cutoff/);
  assert.match(planAuxRamp({ AUXHeaterTemperature_STATE: '33', FluidTemperature_STATE: '20' }, 35).errors.join(), /at least 3 °C above/);
  assert.equal(planAuxRamp({ AUXHeaterTemperature_STATE: '20', FluidTemperature_STATE: '20' }, 120).ok, false);
});

test('a working heater ramps, reaches the limit, cycles, and finishes with metrics', () => {
  const monitor = createRampMonitor(35);
  let aux = 20;
  let state;
  for (let s = 0; s < 400 && !state?.outcome; s++) {
    const running = s >= 2;
    const relay = running && s >= 17 && aux < 35 ? 1 : 0;
    aux += relay ? 0.25 : (aux > 20 ? -0.05 : 0);
    state = monitor.update(frame(aux.toFixed(1), relay, { Run_MODE: running ? '1' : '0' }), s * 1000);
  }
  assert.equal(state.outcome.status, 'done');
  assert.ok(state.metrics.heatingRateCPerMin > 10 && state.metrics.heatingRateCPerMin < 20, String(state.metrics.heatingRateCPerMin));
  assert.ok(state.metrics.cyclesAtLimit >= 1);
  assert.ok(state.metrics.overshootC < 1);
  assert.equal(state.metrics.responseDelayS < 10, true);
});

test('stops when the relay is ON but the reading does not rise (heater dead or sensor not on the heater)', () => {
  const monitor = createRampMonitor(35);
  let state;
  for (let s = 0; s < 120 && !state?.outcome; s++) state = monitor.update(frame('20', s >= 5 ? 1 : 0), s * 1000);
  assert.equal(state.outcome.status, 'aborted');
  assert.match(state.outcome.reason, /rose less than 1 °C/);
});

test('stops on overshoot, a 999 reading, Run turning off, or a relay that never switches', () => {
  const over = createRampMonitor(35);
  over.update(frame('34', 1), 0);
  assert.match(over.update(frame('41', 1), 1000).outcome.reason, /more than 5 °C over/);

  const fault = createRampMonitor(35);
  fault.update(frame('25', 1), 0);
  assert.match(fault.update(frame('999', 1), 1000).outcome.reason, /999/);

  const stopped = createRampMonitor(35);
  stopped.update(frame('25', 1), 0);
  assert.match(stopped.update(frame('26', 0, { Run_MODE: '0' }), 1000).outcome.reason, /Run turned off/);

  const never = createRampMonitor(35);
  let state;
  for (let s = 0; s < 60 && !state?.outcome; s++) state = never.update(frame('20', 0), s * 1000);
  assert.match(state.outcome.reason, /never switched ON/);
});
