/* ===== temperature-roles.js — What every temperature reading and setpoint is for =====
   One place that names the temperature hardware on this IDS, so Operation, Live I/O, Settings and
   the Heater check all describe it the same way. Control rules are from the disassembled R17
   firmware (FIRMWARE_SPEC_R17.md §6).

   This machine: the fluid temperature comes from the T-junction THERMISTOR after the printheads and
   is controlled by the small inline AUX heater. The large MAIN heater system and the FLUID
   THERMOCOUPLE input are not used. */

export const UNUSED_HARDWARE_SUMMARY =
  'Not used on this machine: the large main heater system (main relay + main heater thermocouple) and the fluid thermocouple input.';

export const TEMPERATURE_ROLES = {
  FluidTemperature_STATE: {
    name: 'Fluid temperature',
    short: 'Thermistor after printheads · controlled',
    purpose: 'T-junction thermistor after the printheads. This is the reading the Fluid Temp target controls.'
  },
  AUXHeaterTemperature_STATE: {
    name: 'Aux heater temperature',
    short: 'Inline heater sensor · capped by Max Heater',
    purpose: 'Sensor on the small inline heater. R17 switches the aux heater on below the Heater Temp target and cuts it off above Max Heater Temp.'
  },
  MainHeaterTemperature_STATE: {
    name: 'Main heater thermocouple',
    short: 'Large heater · not used',
    purpose: 'Large heater system, not used on this machine. The input is empty, so it reads 999 and the HTC alarm is expected.',
    unused: true
  },
  AUXHeaterSSR_STATE: {
    name: 'Aux heater relay',
    short: 'Switches the inline heater',
    purpose: 'Relay that powers the small inline heater.'
  },
  MainHeaterSSR_STATE: {
    name: 'Main heater relay',
    short: 'Large heater · not used',
    purpose: 'Relay for the large heater system, not used on this machine. R17 keeps it off while the main thermocouple reads 999.',
    unused: true
  },
  Temperature_SETPOINT: {
    name: 'Fluid Temp target',
    short: 'Target for the thermistor',
    purpose: 'What the fluid thermistor should read.'
  },
  TemperatureMAX_SETPOINT: {
    name: 'Max Heater Temp',
    short: 'Aux heater cutoff',
    purpose: 'Hard limit on the aux heater sensor: the heater is cut off above it and its target never goes above it. Keep it at a temperature the ink and plumbing can safely take.'
  },
  HeaterTemperature_SETPOINT: {
    name: 'Heater Temp (auto-adjusted)',
    short: 'Aux heater target · set by R17',
    purpose: 'Aux heater target. R17 adjusts it every 15 s from the fluid error, between the Fluid Temp target and Max Heater Temp. Normally leave it alone.'
  },
  FluidThermistor_SETUP: {
    name: 'Fluid thermistor detected',
    short: 'Fluid reading source',
    purpose: 'Detected by R17, not a setting. 1 = the thermistor is giving a reading.'
  },
  FluidThermocouple_SETUP: {
    name: 'Fluid thermocouple detected',
    short: 'Not used · keep input empty',
    purpose: 'Detected by R17, not a setting. Not used on this machine: if a thermocouple is plugged into this input, R17 uses it instead of the thermistor. Should be 0.',
    unused: true
  },
  Heater_SETUP: {
    name: 'Heater fault trip enabled',
    short: 'Main-heater 10 s trip',
    purpose: 'When 1, R17 stops Run if the main heater relay stays on for 10 s straight with a valid main thermocouple. Does not affect the aux heater.'
  }
};

export function temperatureRole(key) {
  return TEMPERATURE_ROLES[key] || null;
}
