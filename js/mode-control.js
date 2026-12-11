/* Shared operating-mode definitions and safe command planning. */

export const MODE_KEYS = ['Run_MODE', 'Purge_MODE', 'Flush_MODE', 'Drain_MODE'];
export const MAINTENANCE_MODE_KEYS = ['Purge_MODE', 'Flush_MODE', 'Drain_MODE'];
export const GUI_AUTO_OFF_DEFAULTS = {
  Purge_MODE: 30,
  Drain_MODE: 60
};
export const GUI_AUTO_OFF_OPTIONS = [0, 15, 30, 60, 120, 300];

export const MODE_DEFINITIONS = {
  Purge_MODE: {
    label: 'Purge', durationSeconds: null,
    purpose: 'Pulse the recirculation path while the system is stopped.',
    outputs: ['Recirculation pump (100 ms pulses)', 'Input pump (conditional)'],
    use: 'Line preparation or clearing only after verifying the physical hose route and waste destination.',
    warning: 'R17 does not independently open the flush or drain hardware. The 1 s dashboard poll can miss its short pulses.'
  },
  Flush_MODE: {
    label: 'Flush', durationSeconds: 5,
    purpose: 'Run the dedicated flush pump and flush valve for a timed cleaning cycle.',
    outputs: ['Flush pump', 'Flush valve'],
    use: 'Cleaning with compatible flush fluid connected and waste safely routed.',
    warning: 'Known R17 firmware defect: the five-second timer is not reset when a new cycle starts, so this command may clear immediately.'
  },
  Drain_MODE: {
    label: 'Drain', durationSeconds: null,
    purpose: 'Open both manifold valves and run the drain pump while stopped.',
    outputs: ['Drain pump', 'Manifold valve 1', 'Manifold valve 2'],
    use: 'Emptying the verified manifold path before service or a fluid change.',
    warning: 'The firmware commands DrainValve_STATE OFF in this mode. Verify the real hose destination before use.'
  }
};

/**
 * Stop & Drain: after Run_MODE=0, R17 winds down (vacuum pump off after ~5 s, drain-pump wind-down
 * gated by a 14 s timer). Drain is only started once Run and the vacuum pump read back OFF and this
 * long has passed since Run OFF was confirmed.
 */
export const STOP_DRAIN_SETTLE_MS = 15_000;
/** Give up (and do not start Drain) if the wind-down is not confirmed within this time. */
export const STOP_DRAIN_TIMEOUT_MS = 60_000;

/** 'stopping' until Run reads OFF, then 'settling' until the wind-down is over, then 'ready'. */
export function stopDrainPhase(data, stopConfirmedAt, now, settleMs = STOP_DRAIN_SETTLE_MS) {
  if (Number(data?.Run_MODE) !== 0 || data?.Run_MODE === undefined) return 'stopping';
  if (!Number.isFinite(stopConfirmedAt)) return 'settling';
  if (data?.VacuumPump_STATE !== undefined && Number(data.VacuumPump_STATE) !== 0) return 'settling';
  return now - stopConfirmedAt >= settleMs ? 'ready' : 'settling';
}

export function allModesOffCommands() {
  return MODE_KEYS.map(key => JSON.stringify({ [key]: '0' }));
}

export function activeMaintenanceMode(data = {}, excluding = '') {
  return MAINTENANCE_MODE_KEYS.find(key => key !== excluding && Number(data[key]) === 1) || null;
}

export function modeReadbackMatches(data, key, expected) {
  return data?.[key] !== undefined && Number(data[key]) === Number(expected);
}

export function formatCountdown(milliseconds) {
  const seconds = Math.max(0, Math.ceil(Number(milliseconds) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

export function normalizeAutoOffSeconds(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return GUI_AUTO_OFF_OPTIONS.includes(parsed) ? parsed : fallback;
}
