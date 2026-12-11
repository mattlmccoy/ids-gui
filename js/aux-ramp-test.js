/* ===== aux-ramp-test.js — Aux heater ramp test: plan, safety stops, metrics =====
   Pure logic (no DOM, no I/O) for the Commissioning "Aux heater ramp test". R17 has no direct
   aux-relay command, so the test pins the aux heater target to the test limit:
     TemperatureMAX = limit, Temperature (fluid) = min(limit, 70), HeaterTemperature = limit.
   R17 clamps HeaterTemperature to [Temperature, TemperatureMAX] on its 15 s update, so with both
   ends at the limit the target cannot drift. In Run (heaters start 15 s in, recirculation pump on),
   the aux relay heats until the aux reading reaches the limit and the watchdog cuts it above.
   See FIRMWARE_SPEC_R17.md §6. */

import { readTemperature } from './heater-check.js';

export const RAMP_DEFAULTS = {
  overshootLimitC: 5,          // abort if the aux reading goes this far above the limit
  noRiseWindowMs: 60_000,      // relay ON this long with less than minRiseC of rise = not heating / not tracking
  minRiseC: 1,
  relayStartGraceMs: 45_000,   // after Run is seen: R17's 15 s heater delay + margin
  reachBandC: 0.5,             // "at the limit" = within this of it
  holdMs: 60_000,              // observe cycling at the limit this long, then finish
  timeoutMs: 10 * 60_000,
  maxSamples: 3000
};

export const RAMP_SETPOINT_KEYS = ['TemperatureMAX_SETPOINT', 'Temperature_SETPOINT', 'HeaterTemperature_SETPOINT'];

/** Validate and build the setpoint commands, plus what to restore afterwards. */
export function planAuxRamp(current = {}, limitC) {
  const errors = [];
  const limit = Number(limitC);
  const aux = readTemperature(current.AUXHeaterTemperature_STATE);
  const fluid = readTemperature(current.FluidTemperature_STATE);
  if (!Number.isInteger(limit) || limit < 20 || limit > 100) errors.push('Test limit must be a whole number from 20 to 100 °C.');
  if (aux.fault || aux.value === null) errors.push('The aux heater reading is 999 or missing. Fix the sensor before heating: it is the aux heater\'s only over-temperature cutoff.');
  if (fluid.fault || fluid.value === null) errors.push('The fluid reading is 999 or missing.');
  if (aux.value !== null && Number.isFinite(limit) && limit < aux.value + 3) errors.push(`Test limit must be at least 3 °C above the current aux reading (${aux.value} °C).`);
  const fluidTarget = Math.min(limit, 70); // GUI allowlist caps Temperature_SETPOINT at 70
  const restore = {};
  for (const key of RAMP_SETPOINT_KEYS) if (current[key] !== undefined && current[key] !== '') restore[key] = String(current[key]);
  return {
    ok: errors.length === 0,
    errors,
    limit,
    commands: [
      { TemperatureMAX_SETPOINT: String(limit) },
      { Temperature_SETPOINT: String(fluidTarget) },
      { HeaterTemperature_SETPOINT: String(limit) }
    ],
    restore,
    runWasOn: Number(current.Run_MODE) === 1
  };
}

/** Feed one telemetry sample per frame; returns the current verdict. */
export function createRampMonitor(limit, options = {}) {
  const o = { ...RAMP_DEFAULTS, ...options };
  const samples = [];
  let startedAt = null;
  let runSeenAt = null;
  let firstOnAt = null;
  let onSince = null;
  let onStartReading = null;
  let firstRiseAt = null;
  let reachedAt = null;
  let lastRelay = null;
  let cyclesAtLimit = 0;
  let relayOnAboveLimit = 0;
  let outcome = null; // { status: 'done' | 'aborted', reason }

  const metrics = () => {
    const readings = samples.filter(s => s.aux !== null).map(s => s.aux);
    const baseline = samples.filter(s => firstOnAt === null || s.at < firstOnAt).map(s => s.aux).filter(v => v !== null);
    const startAux = readings[0] ?? null;
    const peak = readings.length ? Math.max(...readings) : null;
    const riseSample = firstRiseAt !== null ? samples.find(s => s.at === firstRiseAt) : null;
    const reachSample = reachedAt !== null ? samples.find(s => s.at === reachedAt) : null;
    const ratePerMin = riseSample && reachSample && reachSample.at > riseSample.at
      ? ((reachSample.aux - riseSample.aux) / ((reachSample.at - riseSample.at) / 60_000)) : null;
    return {
      limit,
      startAux,
      startFluid: samples[0]?.fluid ?? null,
      endFluid: samples.at(-1)?.fluid ?? null,
      peak,
      overshootC: peak !== null ? peak - limit : null,
      responseDelayS: firstOnAt !== null && firstRiseAt !== null ? (firstRiseAt - firstOnAt) / 1000 : null,
      heatingRateCPerMin: ratePerMin,
      timeToLimitS: firstOnAt !== null && reachedAt !== null ? (reachedAt - firstOnAt) / 1000 : null,
      cyclesAtLimit,
      relayOnAboveLimitSamples: relayOnAboveLimit,
      baselineNoiseC: baseline.length >= 3 ? stdev(baseline) : null,
      durationS: startedAt !== null && samples.length ? (samples.at(-1).at - startedAt) / 1000 : 0
    };
  };

  const finish = (status, reason) => { if (!outcome) outcome = { status, reason }; };

  return {
    update(frame, at = Date.now()) {
      if (outcome) return this.state();
      const aux = readTemperature(frame.AUXHeaterTemperature_STATE);
      const fluid = readTemperature(frame.FluidTemperature_STATE);
      const relay = Number(frame.AUXHeaterSSR_STATE) === 1 ? 1 : Number(frame.AUXHeaterSSR_STATE) === 0 ? 0 : null;
      const run = Number(frame.Run_MODE) === 1 ? 1 : Number(frame.Run_MODE) === 0 ? 0 : null;
      if (startedAt === null) startedAt = at;
      if (samples.length < o.maxSamples) {
        samples.push({ at, aux: aux.value, fluid: fluid.value, relay, run, heaterSetpoint: Number(frame.HeaterTemperature_SETPOINT) || null });
      }

      if (aux.fault) return finish('aborted', 'The aux heater reading went to 999. Heating stopped.'), this.state();
      if (fluid.fault) return finish('aborted', 'The fluid reading went to 999. Heating stopped.'), this.state();
      if (run === 1 && runSeenAt === null) runSeenAt = at;
      if (run === 0 && runSeenAt !== null) return finish('aborted', 'Run turned off during the test.'), this.state();
      if (aux.value !== null && aux.value > limit + o.overshootLimitC) {
        return finish('aborted', `The aux reading reached ${aux.value} °C, more than ${o.overshootLimitC} °C over the ${limit} °C limit. Heating stopped.`), this.state();
      }
      if (at - startedAt > o.timeoutMs) return finish('aborted', `Timed out after ${Math.round(o.timeoutMs / 60_000)} min without finishing.`), this.state();

      if (relay === 1) {
        if (firstOnAt === null) firstOnAt = at;
        if (lastRelay !== 1) { onSince = at; onStartReading = aux.value; }
        if (aux.value !== null && aux.value > limit + 1) relayOnAboveLimit += 1;
        if (reachedAt !== null && lastRelay === 0) cyclesAtLimit += 1;
      } else if (relay === 0) {
        onSince = null;
      }
      lastRelay = relay ?? lastRelay;

      const firstReading = samples.find(s => s.aux !== null)?.aux;
      if (firstOnAt !== null && firstRiseAt === null && aux.value !== null && firstReading !== undefined && aux.value >= firstReading + o.minRiseC) firstRiseAt = at;
      if (reachedAt === null && aux.value !== null && aux.value >= limit - o.reachBandC) reachedAt = at;

      if (firstOnAt === null && runSeenAt !== null && at - runSeenAt > o.relayStartGraceMs) {
        return finish('aborted', 'The aux relay never switched ON. Check that the recirculation pump runs in Run and that the aux heater is wired to the aux relay.'), this.state();
      }
      if (onSince !== null && reachedAt === null && at - onSince >= o.noRiseWindowMs && aux.value !== null && onStartReading !== null && aux.value - onStartReading < o.minRiseC) {
        return finish('aborted', `The aux relay was ON for ${Math.round((at - onSince) / 1000)} s but the aux reading rose less than ${o.minRiseC} °C. Either the heater is not heating or the sensor is not on the heater. Heating stopped.`), this.state();
      }
      if (reachedAt !== null && at - reachedAt >= o.holdMs) finish('done', `Reached the ${limit} °C limit and held it for ${Math.round(o.holdMs / 1000)} s.`);
      return this.state();
    },
    abort(reason) { finish('aborted', reason); return this.state(); },
    state() {
      const phase = outcome ? outcome.status
        : reachedAt !== null ? 'holding'
          : firstOnAt !== null ? 'heating'
            : runSeenAt !== null ? 'waiting-for-relay' : 'starting';
      return { phase, outcome, metrics: metrics(), samples };
    }
  };
}

function stdev(values) {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length);
}
