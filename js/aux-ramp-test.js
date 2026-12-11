/* ===== aux-ramp-test.js — Aux heater unit test: record the heater's own sensor =====
   Pure logic for the Commissioning "Aux heater unit test". It never sends commands: R17 can only
   power the aux heater in Run with the recirculation pump running (FIRMWARE_SPEC_R17.md §6), so
   for a test without the ink system the operator powers the heater externally (bench supply or
   separate relay) and marks when it goes ON and OFF. The recorder reads the aux heater sensor,
   which R17 keeps updating while stopped, and reports how the heater and its sensor respond. */

import { readTemperature } from './heater-check.js';

const MAX_SAMPLES = 5000;

export function createHeaterRecorder({ alarmLimitC } = {}) {
  const limit = Number(alarmLimitC);
  const samples = [];
  const marks = []; // { at, kind: 'on' | 'off' }

  return {
    update(frame, at = Date.now()) {
      const aux = readTemperature(frame.AUXHeaterTemperature_STATE);
      const fluid = readTemperature(frame.FluidTemperature_STATE);
      if (samples.length < MAX_SAMPLES) {
        samples.push({ at, aux: aux.value, auxFault: aux.fault, fluid: fluid.value, relay: Number(frame.AUXHeaterSSR_STATE) === 1 ? 1 : 0, run: Number(frame.Run_MODE) === 1 ? 1 : 0 });
      }
      return this.state();
    },
    mark(kind, at = Date.now()) {
      if (kind === 'on' || kind === 'off') marks.push({ at, kind });
      return this.state();
    },
    state() {
      const last = samples.at(-1) || null;
      const alerts = [];
      if (last?.auxFault) alerts.push('The aux heater sensor reads 999 (disconnected or out of range). Cut heater power.');
      if (last?.aux !== null && last?.aux !== undefined && Number.isFinite(limit) && last.aux >= limit) {
        alerts.push(`The aux heater sensor reads ${last.aux.toFixed(1)} °C, at or above your ${limit} °C alarm limit. Cut heater power now.`);
      }
      if (last?.run === 1) alerts.push('Run is on: R17 may also be switching the aux heater relay. Stop Run for a heater-only test.');
      return { samples, marks, alerts, heaterOn: marks.at(-1)?.kind === 'on', metrics: heaterMetrics(samples, marks, limit) };
    }
  };
}

/** Response of the heater's own sensor around the operator's ON/OFF marks. */
export function heaterMetrics(samples, marks, limit = NaN) {
  const valid = samples.filter(s => s.aux !== null);
  const firstOn = marks.find(m => m.kind === 'on');
  const firstOff = firstOn ? marks.find(m => m.kind === 'off' && m.at > firstOn.at) : null;
  const before = firstOn ? valid.filter(s => s.at <= firstOn.at) : valid;
  const baselineReadings = before.slice(-20).map(s => s.aux);
  const baseline = baselineReadings.length ? mean(baselineReadings) : null;
  const heating = firstOn ? valid.filter(s => s.at >= firstOn.at && (!firstOff || s.at <= firstOff.at)) : [];
  const riseSample = baseline === null ? null : heating.find(s => s.aux >= baseline + 1);
  const afterOff = firstOff ? valid.filter(s => s.at >= firstOff.at) : [];
  const offReading = afterOff[0]?.aux ?? null;
  const peakSample = firstOn ? valid.filter(s => s.at >= firstOn.at).reduce((best, s) => (!best || s.aux > best.aux ? s : best), null) : null;
  const coolWindow = peakSample ? afterOff.filter(s => s.at >= peakSample.at && s.at <= peakSample.at + 120_000) : [];
  return {
    baselineC: baseline,
    baselineNoiseC: baselineReadings.length >= 3 ? stdev(baselineReadings) : null,
    responseDelayS: firstOn && riseSample ? (riseSample.at - firstOn.at) / 1000 : null,
    heatingRateCPerMin: slopePerMin(riseSample ? heating.filter(s => s.at >= riseSample.at) : []),
    peakC: peakSample?.aux ?? null,
    riseC: peakSample && baseline !== null ? peakSample.aux - baseline : null,
    overshootAfterOffC: offReading !== null && peakSample && peakSample.at >= firstOff.at ? peakSample.aux - offReading : (offReading !== null ? 0 : null),
    coolingRateCPerMin: slopePerMin(coolWindow),
    reachedAlarmLimit: Number.isFinite(limit) && valid.some(s => s.aux >= limit),
    durationS: samples.length ? (samples.at(-1).at - samples[0].at) / 1000 : 0
  };
}

function slopePerMin(points) {
  if (points.length < 3) return null;
  const t0 = points[0].at;
  const xs = points.map(p => (p.at - t0) / 60_000);
  const ys = points.map(p => p.aux);
  const mx = mean(xs);
  const my = mean(ys);
  const den = xs.reduce((sum, x) => sum + (x - mx) ** 2, 0);
  return den ? xs.reduce((sum, x, i) => sum + (x - mx) * (ys[i] - my), 0) / den : null;
}

function mean(values) { return values.reduce((sum, v) => sum + v, 0) / values.length; }
function stdev(values) { const m = mean(values); return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / values.length); }
