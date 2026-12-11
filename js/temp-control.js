/* ===== temp-control.js — Smooth fluid temperature control through the aux heater =====
   Pure logic, run by the background serial link (js/serial-worker.js) every CONTROL_PERIOD_MS.

   R17's own loop adds the whole fluid error to the aux heater target every 15 s, which slams the
   heater to Max Heater Temp. This PI controller computes the aux heater target itself:
     heater target = fluid target + Kp·error + I,   I += Ki·error·dt   (no wind-up while saturated)
   limited to [current fluid reading, Max Heater Temp] and to a gentle rise rate. To stop R17's
   15 s step from fighting it, Temperature_SETPOINT is kept at the current fluid reading, so R17
   sees zero error; the real fluid target lives in the GUI. Max Heater Temp stays the firmware's
   hard cutoff on the aux heater sensor. See FIRMWARE_SPEC_R17.md §6. */

import { readTemperature } from './heater-check.js';

export const CONTROL_PERIOD_MS = 5000;
export const RISE_LIMIT_C_PER_MIN = 10; // heater target never climbs faster than this
export const SAFE_HEATER_TARGET_C = 20; // lowest target the GUI allowlist accepts: aux heater effectively off

export const TEMP_CONTROL_DEFAULTS = { enabled: false, targetC: 25, maxC: 35, kp: 3, ki: 0.02 };

export function normalizeTempControlConfig(config = {}) {
  const pick = (value, fallback, min, max, integer) => {
    const n = Number(value);
    if (value === '' || value === null || value === undefined || !Number.isFinite(n)) return fallback;
    const clamped = Math.min(max, Math.max(min, n));
    return integer ? Math.round(clamped) : clamped;
  };
  const targetC = pick(config.targetC, TEMP_CONTROL_DEFAULTS.targetC, 15, 69, true);
  const maxC = Math.max(targetC + 1, pick(config.maxC, TEMP_CONTROL_DEFAULTS.maxC, 21, 100, true));
  return {
    enabled: config.enabled === true,
    targetC,
    maxC,
    kp: pick(config.kp, TEMP_CONTROL_DEFAULTS.kp, 0, 20, false),
    ki: pick(config.ki, TEMP_CONTROL_DEFAULTS.ki, 0, 1, false)
  };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function createTempController(rawConfig) {
  const config = normalizeTempControlConfig({ ...rawConfig, enabled: true });
  let integral = 0;
  let lastHeater = null;
  let lastAt = null;

  const setpointCommands = (data, values) => Object.entries(values)
    .filter(([key, value]) => Number(data[key]) !== value)
    .map(([key, value]) => ({ [key]: String(value) }));

  return {
    config,
    /** One control step from the latest merged telemetry. Returns commands to send and a status. */
    step(data = {}, now = Date.now()) {
      const fluid = readTemperature(data.FluidTemperature_STATE);
      const aux = readTemperature(data.AUXHeaterTemperature_STATE);
      const base = { targetC: config.targetC, maxC: config.maxC, fluid: fluid.value, aux: aux.value };
      if (Number(data.Run_MODE) !== 1) {
        integral = 0; lastHeater = null; lastAt = null;
        return { commands: [], status: { ...base, state: 'idle', message: 'Waiting for Run.' } };
      }
      if (fluid.value === null || aux.value === null) {
        integral = 0; lastHeater = null; lastAt = null;
        const which = fluid.value === null ? 'fluid thermistor' : 'aux heater sensor';
        return {
          commands: setpointCommands(data, { TemperatureMAX_SETPOINT: config.maxC, HeaterTemperature_SETPOINT: SAFE_HEATER_TARGET_C }),
          status: { ...base, state: 'fault', heaterTargetC: SAFE_HEATER_TARGET_C, message: `No valid ${which} reading: heater target held at ${SAFE_HEATER_TARGET_C} °C (heater off).` }
        };
      }
      const dt = lastAt === null ? 0 : (now - lastAt) / 1000;
      lastAt = now;
      const error = config.targetC - fluid.value;
      const lower = Math.max(SAFE_HEATER_TARGET_C, Math.round(fluid.value));
      const upper = config.maxC;
      const unclamped = config.targetC + config.kp * error + integral;
      const pushingHigh = unclamped >= upper && error > 0;
      const pushingLow = unclamped <= lower && error < 0;
      if (!pushingHigh && !pushingLow) integral = clamp(integral + config.ki * error * dt, -upper, upper);
      let heater = clamp(config.targetC + config.kp * error + integral, lower, upper);
      if (lastHeater === null) lastHeater = clamp(aux.value, lower, upper); // ramp from where the heater is now
      if (heater > lastHeater) heater = Math.min(heater, lastHeater + (RISE_LIMIT_C_PER_MIN * Math.max(dt, CONTROL_PERIOD_MS / 1000)) / 60);
      lastHeater = heater;
      const heaterTargetC = clamp(Math.round(heater), lower, upper);
      const fluidSetpoint = clamp(Math.round(fluid.value), 0, 70); // R17 then sees ~0 error on its 15 s step
      return {
        commands: setpointCommands(data, {
          TemperatureMAX_SETPOINT: config.maxC,
          Temperature_SETPOINT: fluidSetpoint,
          HeaterTemperature_SETPOINT: heaterTargetC
        }),
        status: { ...base, state: 'controlling', heaterTargetC, errorC: error, integralC: integral, message: `Fluid ${fluid.value.toFixed(1)} °C → target ${config.targetC} °C; aux heater target ${heaterTargetC} °C.` }
      };
    },
    /** Hand control back to R17 at the operator's fluid target. */
    releaseCommands() {
      return [{ Temperature_SETPOINT: String(config.targetC) }];
    }
  };
}
