/* ===== heater-check.js — Which sensor is each heater relay actually following? =====
   Pure logic (no DOM) behind the Commissioning "Heater check" panel. It watches telemetry only and
   never sends commands. Disassembled R17 (FIRMWARE_SPEC_R17.md §6): the main relay is ON while the
   fluid reading is below Temperature_SETPOINT (main heater thermocouple only as the max cutoff); the
   aux relay is ON while the aux heater reading is below HeaterTemperature_SETPOINT, which R17 itself
   nudges every 15 s from the fluid error. This log lets the machine confirm that. */

export const HEATER_SENSORS = [
  { key: 'FluidTemperature_STATE', label: 'Fluid temperature', setpointKey: 'Temperature_SETPOINT' },
  { key: 'MainHeaterTemperature_STATE', label: 'Main heater thermocouple', setpointKey: 'HeaterTemperature_SETPOINT' },
  { key: 'AUXHeaterTemperature_STATE', label: 'Aux heater thermocouple', setpointKey: 'HeaterTemperature_SETPOINT' }
];

export const HEATER_RELAYS = [
  { key: 'MainHeaterSSR_STATE', label: 'Main heater relay' },
  { key: 'AUXHeaterSSR_STATE', label: 'Aux heater relay' }
];

export const HEATER_SETPOINT_KEYS = ['Temperature_SETPOINT', 'HeaterTemperature_SETPOINT', 'TemperatureMAX_SETPOINT'];
export const HEATER_SETUP_KEYS = ['Heater_SETUP', 'FluidThermistor_SETUP', 'FluidThermocouple_SETUP'];

/** R17 writes 999 when a thermocouple read fails (unplugged / broken). */
export const SENSOR_FAULT_VALUE = 999;
/** A heater-setpoint change this soon after a GUI command (or a Run change) is explained by it. */
export const COMMAND_EXPLAINS_MS = 10_000;

export function readTemperature(value) {
  const numeric = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(numeric)) return { value: null, fault: false };
  if (numeric === SENSOR_FAULT_VALUE) return { value: null, fault: true };
  return { value: numeric, fault: false };
}

function readBit(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  return numeric === 1 ? 1 : numeric === 0 ? 0 : null;
}

function readNumber(value) {
  const numeric = Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(numeric) ? null : numeric;
}

function snapshotOf(frame) {
  const temps = {};
  for (const sensor of HEATER_SENSORS) temps[sensor.key] = readNumber(frame[sensor.key]);
  const setpoints = {};
  for (const key of HEATER_SETPOINT_KEYS) setpoints[key] = readNumber(frame[key]);
  return { temps, setpoints, run: readBit(frame.Run_MODE) };
}

/** Running log of relay switches and heater-setpoint changes, built from telemetry frames. */
export function createHeaterLog({ maxEvents = 500 } = {}) {
  let current = {};
  let previousSnap = null;
  let lastRelay = {};
  let lastHeaterSetpoint = null;
  let lastRun = null;
  let lastRunChangeAt = -Infinity;
  let lastCommandAt = -Infinity;
  let firstAt = null;
  let lastAt = null;
  let relayEvents = [];
  let setpointChanges = [];

  const trim = list => (list.length > maxEvents ? list.slice(-maxEvents) : list);

  return {
    ingest(frame, now = Date.now()) {
      if (!frame || typeof frame !== 'object') return;
      current = { ...current, ...frame };
      if (firstAt === null) firstAt = now;
      lastAt = now;
      const snap = snapshotOf(current);

      if (snap.run !== null) {
        if (lastRun !== null && snap.run !== lastRun) lastRunChangeAt = now;
        lastRun = snap.run;
      }
      for (const relay of HEATER_RELAYS) {
        const bit = readBit(frame[relay.key]);
        if (bit === null) continue;
        const previous = lastRelay[relay.key];
        lastRelay[relay.key] = bit;
        if (previous === undefined || previous === bit) continue;
        // Telemetry is polled ~1 s apart, so the controller may have switched on the previous
        // reading; keep it as well.
        relayEvents = trim([...relayEvents, { at: now, relay: relay.key, on: bit === 1, ...snap, tempsBefore: previousSnap?.temps || null }]);
      }
      const heaterSetpoint = readNumber(frame.HeaterTemperature_SETPOINT);
      if (heaterSetpoint !== null) {
        if (lastHeaterSetpoint !== null && heaterSetpoint !== lastHeaterSetpoint) {
          const explainedBy = now - lastCommandAt <= COMMAND_EXPLAINS_MS ? 'gui-command'
            : now - lastRunChangeAt <= COMMAND_EXPLAINS_MS ? 'run-change'
              : null;
          setpointChanges = trim([...setpointChanges, {
            at: now, from: lastHeaterSetpoint, to: heaterSetpoint, explainedBy,
            fluid: snap.temps.FluidTemperature_STATE, fluidSetpoint: snap.setpoints.Temperature_SETPOINT
          }]);
        }
        lastHeaterSetpoint = heaterSetpoint;
      }
      previousSnap = snap;
    },
    /** Any GUI command that can move the heater setpoint (directly, via clamping, or via Stop). */
    noteCommand(json, now = Date.now()) {
      let command;
      try { command = JSON.parse(json); } catch (_) { return; }
      if (!command || typeof command !== 'object') return;
      if (['HeaterTemperature_SETPOINT', 'Temperature_SETPOINT', 'TemperatureMAX_SETPOINT', 'Run_MODE'].some(key => key in command)) {
        lastCommandAt = now;
      }
    },
    clear() {
      relayEvents = [];
      setpointChanges = [];
      firstAt = lastAt;
    },
    snapshot() {
      return { current: { ...current }, relayEvents: [...relayEvents], setpointChanges: [...setpointChanges], firstAt, lastAt };
    }
  };
}

/**
 * For one relay, test each sensor as "the thing it switches on": a bang-bang controller turns the
 * relay ON while that sensor is below its setpoint and OFF once it reaches it. Switches caused by
 * Run stopping are left out. An OFF above TemperatureMAX counts as the over-temperature cutoff.
 */
export function analyzeRelay(relayEvents, relayKey, { toleranceC = 1 } = {}) {
  const all = relayEvents.filter(event => event.relay === relayKey);
  const runStops = all.filter(event => !event.on && event.run === 0).length;
  const scored = all.filter(event => !(!event.on && event.run === 0));
  const onCount = all.filter(event => event.on).length;
  const candidates = HEATER_SENSORS.map(sensor => {
    let usable = 0;
    let consistent = 0;
    let cutoffs = 0;
    const distances = [];
    for (const event of scored) {
      const reference = event.setpoints?.[sensor.setpointKey];
      const readings = [event.temps?.[sensor.key], event.tempsBefore?.[sensor.key]]
        .filter(temp => Number.isFinite(temp) && temp !== SENSOR_FAULT_VALUE);
      if (!readings.length || !Number.isFinite(reference)) continue;
      usable += 1;
      const max = event.setpoints?.TemperatureMAX_SETPOINT;
      if (!event.on && Number.isFinite(max) && readings.some(temp => temp > max)) { consistent += 1; cutoffs += 1; continue; }
      const ok = readings.some(temp => (event.on ? temp <= reference + toleranceC : temp >= reference - toleranceC));
      if (ok) consistent += 1;
      distances.push(Math.min(...readings.map(temp => Math.abs(temp - reference))));
    }
    return {
      key: sensor.key, label: sensor.label, setpointKey: sensor.setpointKey,
      usable, consistent, cutoffs,
      ratio: usable ? consistent / usable : 0,
      medianDistance: median(distances)
    };
  }).sort((a, b) => (b.ratio - a.ratio) || ((a.medianDistance ?? Infinity) - (b.medianDistance ?? Infinity)) || (b.usable - a.usable));

  const best = candidates[0];
  const runner = candidates[1];
  let verdict = 'collecting';
  if (!all.length) verdict = 'no-switching';
  else if (best && best.usable >= 4 && best.ratio >= 0.85 && (!runner || runner.ratio < best.ratio - 0.15 || (runner.medianDistance ?? Infinity) > (best.medianDistance ?? Infinity) + 3)) verdict = 'identified';
  else if (best && best.usable >= 4) verdict = 'unclear';
  return { relay: relayKey, switches: all.length, onCount, runStops, candidates, best: verdict === 'identified' ? best : null, verdict };
}

/** Heater-setpoint changes the GUI did not command and a Run change does not explain. */
export function unpromptedSetpointChanges(setpointChanges) {
  return setpointChanges.filter(change => !change.explainedBy);
}

/** Which temperature moved most since the operator marked a baseline (for "warm one sensor"). */
export function sensorMovement(baseline, current, { minDeltaC = 1 } = {}) {
  const rows = HEATER_SENSORS.map(sensor => {
    const before = readTemperature(baseline?.[sensor.key]);
    const now = readTemperature(current?.[sensor.key]);
    const delta = before.value !== null && now.value !== null ? now.value - before.value : null;
    return { key: sensor.key, label: sensor.label, before: before.value, now: now.value, delta, becameFault: !before.fault && now.fault };
  });
  const moved = rows
    .filter(row => row.delta !== null && Math.abs(row.delta) >= minDeltaC)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return { rows, largest: moved[0] || null, faults: rows.filter(row => row.becameFault) };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Plain-language findings from the current readings, using the disassembled R17 rules (§6).
 */
export function heaterDiagnosis(current = {}) {
  const findings = [];
  const main = readTemperature(current.MainHeaterTemperature_STATE);
  const aux = readTemperature(current.AUXHeaterTemperature_STATE);
  const fluid = readTemperature(current.FluidTemperature_STATE);
  if (main.fault) {
    findings.push({
      level: 'warning',
      text: 'Main heater thermocouple input reads 999 (open). This is the HTC alarm. R17 forces the main heater relay OFF while this input reads above the max temperature, which 999 always is, so a heater wired to the main relay cannot heat. If the main heater is not installed, this alarm is expected and muting it is reasonable; it does not block the aux heater.'
    });
  } else if (main.value === null) {
    findings.push({ level: 'secondary', text: 'No main heater thermocouple reading yet.' });
  }
  if (aux.fault) {
    findings.push({ level: 'danger', text: 'Aux heater temperature reads 999 (its analog input is below range or disconnected). R17 switches the aux relay from this reading, so the aux heater stays OFF.' });
  }
  const tcDetected = Number(current.FluidThermocouple_SETUP) === 1;
  const thermistorDetected = Number(current.FluidThermistor_SETUP) === 1;
  if (current.FluidThermocouple_SETUP !== undefined || current.FluidThermistor_SETUP !== undefined) {
    if (tcDetected) {
      findings.push({ level: 'warning', text: `A fluid thermocouple is detected, so R17 is using it as the fluid temperature instead of the thermistor after the printheads.${thermistorDetected ? ' The thermistor is detected but ignored.' : ''} This input is not used on this machine: unplug it so the thermistor controls.` });
    } else if (thermistorDetected) {
      findings.push({ level: 'info', text: 'Fluid temperature is coming from the thermistor (no fluid thermocouple detected).' });
    }
  }
  if (fluid.fault) findings.push({ level: 'danger', text: 'Fluid temperature reads 999 (FLUID_TC_ERROR): neither a fluid thermocouple nor the thermistor is giving a valid reading, so the main relay logic and the 15 s heater-setpoint adjustment have no fluid temperature.' });
  if (Number(current.Heater_SETUP) === 1 && !main.fault) {
    findings.push({ level: 'secondary', text: 'Heater_SETUP is 1: R17 stops Run with HEATER_ERROR if the main heater relay stays ON for 10 s straight.' });
  }
  return findings;
}
