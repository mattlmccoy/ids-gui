/* Human-readable in-app changelog. Newest entry first.
   Append a new object here for every release so the header "What's new" dropdown stays current. */

export const CHANGELOG = [
  {
    version: '2026-12-18e',
    title: 'Fixed the slow memory leak that crashed the IDS screen',
    items: [
      'The screen sends a status update to the remote viewer about every 2 seconds and never read the replies. Chrome kept every one, so the page grew about 1 MB a minute until the tab crashed after roughly 11 hours, which stopped the IDS. Every reply is now read and released.',
      'Page memory should now stay flat while running instead of climbing all day.'
    ]
  },
  {
    version: '2026-12-18d',
    title: 'Printer console link that works on the lab PC',
    items: [
      'The lab PC runs the printer console (VPI) from its own local server, so the two screens could not see each other. This GUI now sends its readings to that server once a second and picks up console commands there.',
      'The "Allow printer console control" row says whether VPI is linked. If VPI is not running, it says so; the IDS keeps running normally either way.',
      'The first time, Chrome may ask to let this site reach apps on this computer. Allow it.'
    ]
  },
  {
    version: '2026-12-18c',
    title: 'Readable Run trends',
    items: [
      'Run mode trends now take two thirds of the width, with pumps, valves and floats in a compact strip underneath; the unused Pressure and Main Heater tiles are hidden in Run mode.',
      'Vacuum shows a bold 10 s average over the faint raw signal, the current value and setpoint in the header, and the setpoint on a 0-based scale.',
      'Weir, Weir OVF and input pump are shaded bands with a summary of the current state, time up/on and switches per minute. The default window is 5 min.',
      'Quick Setpoints in Run mode are a 2x2 grid with Vacuum and Recirc Drive on top, labels above the inputs.'
    ]
  },
  {
    version: '2026-12-18b',
    title: 'Reconnect after reload, and printer console control',
    items: [
      'After a page reload or GUI update, the IDS reconnects to the controller you allowed before, without a click. R17 stops Run after 45 s without messages from the GUI, which is what stopped the IDS on 2026-12-17 at 20:30. Pressing Disconnect yourself still keeps it disconnected.',
      'New "Allow printer console control" switch in System Control: the VPI printer console can show IDS readings, and while the switch is on it can run, stop, Stop & Drain, All Modes Off, change setpoints and smooth temperature control. Every request goes through the same checks as the buttons here and is logged. The switch turns off on reload or disconnect.'
    ]
  },
  {
    version: '2026-12-18',
    title: 'Run mode',
    items: [
      'New Run mode (Simple | Run | Pro): Operation shows only System Control, Quick Setpoints, fluid temperature control and pumps/valves/floats, with live trends beside them.',
      'Live trends show vacuum against its setpoint and the Weir, Weir OVF and input pump history, over the last 5, 15, 30 or 60 minutes, from the same data as the Trends tab.'
    ]
  },
  {
    version: '2026-12-17',
    title: 'Fix false frozen-screen stop',
    items: [
      'Fixed a bug that stopped the IDS on 2026-12-17: a brief stall of the background link made it think the screen was frozen, it stopped checking, and 10 minutes later it sent All Modes Off while the screen was fine.',
      'The screen now only counts as frozen when 3 or more checks actually sent to it go unanswered for 5 s, and checks continue so recovery is always seen.'
    ]
  },
  {
    version: '2026-12-11c',
    title: 'Smooth fluid temperature control',
    items: [
      'New Fluid temperature control card on Operation: a PI controller in the background link sets the aux heater target from the fluid thermistor every 5 s, rising at most 10 °C/min and never above Max heater, instead of R17 jumping straight to Max Heater Temp.',
      'It keeps running if the screen freezes. If a reading goes invalid it holds the heater target at 20 °C; turning it off hands control back to R17 at your fluid target.',
      'The aux heater ramp test is now a heater-only unit test: it never starts Run or changes setpoints. Power the heater yourself, mark Heater ON/OFF, and it records the heater sensor response (delay, heating rate, peak, cooling) with an alarm limit.'
    ]
  },
  {
    version: '2026-12-11b',
    title: 'Aux heater ramp test and clear temperature labels',
    items: [
      'New Aux heater ramp test (Commissioning → Heater check): heats the aux heater to a test limit, charts the aux reading, relay and fluid, and reports response time, heating rate, overshoot and cycling. It stops heating if the reading does not rise, overshoots by 5 °C, reads 999, or times out, and restores your setpoints.',
      'Every temperature reading and setpoint now says what it is for: the fluid reading is the thermistor after the printheads, the aux heater controls it, and Max Heater Temp caps the heater.',
      'The main heater system and the fluid thermocouple input are marked as not used on this machine (main heater now defaults to not installed).',
      'Quick Setpoints now show Fluid Temp target next to Max Heater Temp; Heater Temp is labeled as auto-adjusted by R17.'
    ]
  },
  {
    version: '2026-12-11',
    title: 'Stop & Drain, and Heater check',
    items: [
      'New Heater check panel on Commissioning (read-only): raw heater readings even when muted, a log of every heater relay switch with all temperatures, and an automatic finding of which sensor each relay follows.',
      'It explains the HTC error in plain terms: with the main heater thermocouple input at 999, R17 keeps the main heater relay off, so that heater cannot heat.',
      'It lists heater-setpoint changes the GUI did not send (R17 adjusts the aux heater target from the fluid error every 15 s).',
      'Heater explanations now follow the disassembled R17: the main relay runs on the fluid reading (main thermocouple is only the max cutoff), the aux relay on the aux heater reading vs the heater setpoint, and the fluid reading uses a detected fluid thermocouple before the thermistor.',
      'New Stop & Drain button on Operation: sends Run OFF, waits for the controller to confirm the stop and finish its wind-down (Run and vacuum pump read back OFF, then 15 s), and only then turns Drain ON.',
      'Click it again to cancel before Drain starts. Run, All Modes Off, Drain OFF, or a lost connection also cancel it; Drain is never started if the stop is not confirmed within 60 s.'
    ]
  },
  {
    version: '2026-12-10',
    title: 'A frozen screen no longer shuts the IDS down',
    items: [
      'The USB link now runs on its own background thread, so the controller keeps being polled even if the IDS screen freezes (the plain grey screen).',
      'If the screen stays frozen past the Frozen-screen stop limit (default 10 min, in "What do these modes do?" on Operation), the link sends All Modes Off on purpose.',
      'Trend charts no longer redraw while the page is hidden behind other windows.',
      'The incident log now records screen freezes, page memory use, and a heartbeat that a Chrome pre-load can no longer break; reconnect attempts no longer flood it.',
      'Fixed a reconnect bug that made every other attempt fail with "The port is already open".'
    ]
  },
  {
    version: '2026-11-19',
    title: 'Persistent shutdown and USB incident history',
    items: [
      'Added a durable System & USB incident log on Debug that survives browser and PC restarts and can be exported for IT.',
      'Records USB removal/return, stale telemetry, serial errors, reconnect attempts, page hide/freeze/exit, long execution gaps, and an inferred unclean shutdown using a 15-second heartbeat.'
    ]
  },
  {
    version: '2026-07-30',
    title: 'Computer pairing restored',
    items: [
      'Computer pairing is now an always-visible Remote access row on Operation, while the full pairing workflow remains available in Settings.',
      'Deployment checks now fail if either pairing surface or its create, connect, and leave-session handlers are removed.'
    ]
  },
  {
    version: '2026-07-29',
    title: 'Workflow navigation',
    items: [
      'Reordered the primary tabs to Operation, Trends, Event Log, Live I/O, Debug, Settings, Commissioning, and Ink Check.',
      'Added persistent, per-machine observed runtime and start counters for the six firmware-reported pumps. The compact table stays collapsed on Debug and never estimates through disconnects, replay, or simulation.'
    ]
  },
  {
    version: '2026-07-23',
    title: 'Reliability, commissioning, and UI fixes',
    items: [
      'Auto-reconnect: the app now reopens the controller automatically after an unexpected USB drop, resuming telemetry only (no commands re-sent).',
      'Commissioning: fixed the every-second page glitch; a disabled-heater HTC alarm no longer blocks the guided tests.',
      'Commissioning: float checks are observational (no forcing floats), plus new "Skip test" and "Start over" controls.',
      'Connect now populates telemetry immediately instead of waiting a full poll interval.',
      'Heater/HTC alarms from a channel marked "not installed" in Settings are reliably suppressed.',
      'Added a global Simple / Pro switch to the header.',
      'Trends: show or hide each chart (Temperature, Pressure / Vacuum, Floats & State).',
      'The printhead inlet/return pressure feature is hidden everywhere unless enabled in Settings.',
      'Kept the old "Flow" name alongside the "Recirc Drive" label.',
      'The pressure tile is labeled "not measured in R17" so its 0 reading is not mistaken for a fault.',
      'Remote viewer simplified: shows only the live machine (older/stale records collapse behind a toggle), status-first with details collapsed.',
      'Remote viewer no longer shows a heater alarm that is suppressed on the main dashboard.',
      'Added this "What\'s new" dropdown and a human-readable changelog.'
    ]
  },
  {
    version: '2026-07-22',
    title: 'Debug page, plumbing map, and commissioning automation',
    items: [
      'Added the Debug page, an animated plumbing map, and a firmware-backed operating-mode guide.',
      'Integrated commissioning automation into the guided wizard with live evidence plots and safety interlocks.',
      'Added the Ink Check workflow, remote alerts and dashboard, and per-channel heater settings.'
    ]
  }
];

/** Latest (top) entry's version, or null when the list is empty. */
export function latestVersion(entries = CHANGELOG) {
  return entries[0]?.version || null;
}

/** How many entries are newer than the version the operator last viewed (list is newest-first). */
export function unseenCount(entries, lastSeenVersion) {
  if (!Array.isArray(entries)) return 0;
  if (!lastSeenVersion) return entries.length;
  const seenIndex = entries.findIndex(entry => entry.version === lastSeenVersion);
  return seenIndex === -1 ? entries.length : seenIndex;
}
