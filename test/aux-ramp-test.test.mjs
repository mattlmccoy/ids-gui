import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeaterRecorder } from '../js/aux-ramp-test.js';

const frame = (aux, extra = {}) => ({ Run_MODE: '0', AUXHeaterTemperature_STATE: String(aux), FluidTemperature_STATE: '20', AUXHeaterSSR_STATE: '0', ...extra });

test('records the heater response around the operator ON/OFF marks', () => {
  const rec = createHeaterRecorder({ alarmLimitC: 60 });
  let aux = 21;
  for (let s = 0; s < 30; s++) rec.update(frame((aux + (s % 2 ? 0.2 : -0.2)).toFixed(1)), s * 1000);
  rec.mark('on', 30_000);
  for (let s = 30; s < 150; s++) { if (s >= 35) aux += 0.2; rec.update(frame(aux.toFixed(1)), s * 1000); } // 5 s lag, 12 °C/min
  rec.mark('off', 150_000);
  for (let s = 150; s < 260; s++) { if (s < 155) aux += 0.2; else aux -= 0.05; rec.update(frame(aux.toFixed(1)), s * 1000); }
  const m = rec.state().metrics;
  assert.ok(Math.abs(m.baselineC - 21) < 0.3);
  assert.ok(m.responseDelayS >= 5 && m.responseDelayS <= 12, String(m.responseDelayS));
  assert.ok(Math.abs(m.heatingRateCPerMin - 12) < 1, String(m.heatingRateCPerMin));
  assert.ok(m.overshootAfterOffC > 0.5, 'keeps rising briefly after power is cut');
  assert.ok(m.coolingRateCPerMin < -2, String(m.coolingRateCPerMin));
  assert.equal(m.reachedAlarmLimit, false);
});

test('never sends anything and only alerts: alarm limit, 999 sensor, Run on', () => {
  const rec = createHeaterRecorder({ alarmLimitC: 40 });
  assert.equal(typeof rec.commands, 'undefined');
  assert.match(rec.update(frame('41')).alerts.join(), /Cut heater power now/);
  assert.match(rec.update(frame('999')).alerts.join(), /reads 999/);
  assert.match(rec.update(frame('25', { Run_MODE: '1' })).alerts.join(), /Stop Run/);
  assert.deepEqual(rec.update(frame('25')).alerts, []);
});
