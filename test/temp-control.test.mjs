import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempController, normalizeTempControlConfig, CONTROL_PERIOD_MS } from '../js/temp-control.js';

/** R17 heater rules (FIRMWARE_SPEC_R17.md §6) + a heater block, a fluid loop, and a 20 s sensor lag. */
function simulate({ useController, minutes = 60, targetC = 30, maxC = 45, startC = 20 }) {
  const sp = { Temperature_SETPOINT: targetC, TemperatureMAX_SETPOINT: maxC, HeaterTemperature_SETPOINT: targetC };
  let aux = startC; let bulk = startC; const lag = Array(20).fill(startC);
  const controller = useController ? createTempController({ targetC, maxC }) : null;
  const trace = [];
  for (let s = 0; s < minutes * 60; s++) {
    const fluidReading = lag[0];
    if (s % 15 === 0) {
      const err = sp.Temperature_SETPOINT - Math.round(fluidReading);
      sp.HeaterTemperature_SETPOINT = Math.min(sp.TemperatureMAX_SETPOINT, Math.max(sp.Temperature_SETPOINT, sp.HeaterTemperature_SETPOINT + err));
    }
    const relay = sp.HeaterTemperature_SETPOINT > aux && aux <= sp.TemperatureMAX_SETPOINT;
    aux += (relay ? 0.5 : 0) - (aux - bulk) * 0.03;
    bulk += (aux - bulk) * 0.004 - (bulk - 20) * 0.001;
    lag.push(bulk); lag.shift();
    const data = { Run_MODE: '1', FluidTemperature_STATE: fluidReading.toFixed(1), AUXHeaterTemperature_STATE: aux.toFixed(1), ...Object.fromEntries(Object.entries(sp).map(([k, v]) => [k, String(v)])) };
    if (controller && s % (CONTROL_PERIOD_MS / 1000) === 0) {
      for (const command of controller.step(data, s * 1000).commands) for (const [k, v] of Object.entries(command)) sp[k] = Number(v);
    }
    trace.push({ s, fluid: fluidReading, aux, heaterSp: sp.HeaterTemperature_SETPOINT });
  }
  const settled = trace.filter(p => p.s >= (minutes - 10) * 60);
  return {
    peakFluid: Math.max(...trace.map(p => p.fluid)),
    peakAux: Math.max(...trace.map(p => p.aux)),
    settledBand: Math.max(...settled.map(p => Math.abs(p.fluid - targetC))),
    maxHeaterSp: Math.max(...trace.map(p => p.heaterSp))
  };
}

test('PI controller settles the lagging fluid reading on target with little overshoot, gentler than R17 alone', () => {
  const r17 = simulate({ useController: false });
  const pi = simulate({ useController: true });
  assert.ok(pi.settledBand <= 1, `settled within ±1 °C (was ±${pi.settledBand.toFixed(2)})`);
  assert.ok(pi.peakFluid - 30 <= 1.5, `overshoot ${(pi.peakFluid - 30).toFixed(2)} °C`);
  assert.ok(pi.peakFluid <= r17.peakFluid, 'no worse overshoot than R17 alone');
  assert.ok(pi.maxHeaterSp <= 45 && pi.peakAux <= 46, 'never past Max Heater Temp');
});

test('no valid fluid or aux reading holds the heater target at 20 °C; Run off does nothing', () => {
  const c = createTempController({ targetC: 30, maxC: 45 });
  const fault = c.step({ Run_MODE: '1', FluidTemperature_STATE: '999', AUXHeaterTemperature_STATE: '30', HeaterTemperature_SETPOINT: '40' }, 0);
  assert.equal(fault.status.state, 'fault');
  assert.deepEqual(fault.commands.find(cmd => 'HeaterTemperature_SETPOINT' in cmd), { HeaterTemperature_SETPOINT: '20' });
  assert.deepEqual(c.step({ Run_MODE: '0', FluidTemperature_STATE: '25', AUXHeaterTemperature_STATE: '25' }, 5000).commands, []);
  assert.deepEqual(c.releaseCommands(), [{ Temperature_SETPOINT: '30' }]);
});

test('config is clamped to safe ranges and keeps Max above the target', () => {
  assert.deepEqual(normalizeTempControlConfig({ enabled: true, targetC: 40, maxC: 30, kp: 99, ki: -1 }), { enabled: true, targetC: 40, maxC: 41, kp: 20, ki: 0 });
  assert.equal(normalizeTempControlConfig({}).enabled, false);
});
