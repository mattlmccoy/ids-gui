# Changelog

All notable changes to this project are documented in this file. The most recent entries are
also shown in-app via the header **What's new** dropdown (see `js/changelog.js`).

## 2026-12-18 (e)

### Fixed
- **IDS tab crashed after ~11 hours and stopped the IDS.** The remote-status relay POST
  (`/api/v1/telemetry`, ~25 a minute) only checked `response.ok` and never read the reply. Chrome
  keeps a fetch and its buffers alive until the body is read, so each one leaked (confirmed against
  the live relay: 200 unread replies left 200 live Resources after forced GC; read or cancelled
  replies left none). The renderer grew ~1 MB a minute to ~850-920 MB and crashed on 2026-12-18 at
  07:44 and 21:20; the background serial link dies with the renderer, so R17 stopped Run 45 s later.
  Every fetch now reads its reply (`drainBody` in `js/utils.js`), including failed-status exits in
  the printer link, relay commands, ntfy fallback, update check and nominal config.
  `test/fetch-body.test.mjs` fails if a fetch in `js/` leaves its reply unread.

## 2026-12-18 (d)

### Fixed
- **Printer console link on the lab PC.** RFAM Suite serves VPI from its local operator
  (`http://127.0.0.1:8020`), a different origin from this GUI, so the BroadcastChannel link never
  reached it. The connected tab now also POSTs its snapshot to `<operator>/api/ids/bridge` every
  second (`X-VPI-Client: 1`, 3 s timeout, 5 s retry when unreachable) and runs the console commands
  returned in the reply through the same handler as the channel; acks go in the next post. Operator
  address: `localStorage['ids.printerBridgeUrl']`, default `http://127.0.0.1:8020`. Needs VPI 0.78.0.
  The allow row shows "VPI linked" / "VPI not reachable".

## 2026-12-18 (c)

### Changed
- **Run mode readability.** At >= 1200 px Operation becomes a grid: controls (34%) on the left,
  Live trends (66%) and a 3-column pumps/valves/floats strip on the right; Pressure and Main Heater
  tiles hidden in Run mode. Vacuum: 10 s rolling mean (bold) over faint raw, value + setpoint in the
  header, setpoint axis from 0. Lanes: filled to each lane's baseline with per-lane state, % up/on
  and switches/min. Default window 5 min; points sorted before averaging. Quick Setpoints 2x2
  (Vacuum, Recirc Drive on top) with labels on their own line.

### Fixed
- The printer-console allow switch now enables when the simulator starts.
- Three characters mangled to `?` by an editing script (log message, changelog).

## 2026-12-18 (b)

### Fixed
- **IDS stopped after a GUI reload/update.** R17's `Do_Handshake` sets `Run_MODE = 0` when no serial
  message arrives for 45 s (`serialEvent` resets `HANDSHAKE_Timer`). A reload or update closed the
  link and nothing reopened it until someone clicked Connect (2026-12-17 20:30:44 reload → Run
  stopped ~45 s later). The page now reopens the previously allowed Arduino on load through the
  background link (`autoConnectOnLoad`, `pickAutoConnectPort`); pressing Disconnect records the
  operator's choice and suppresses it.

### Added
- **Printer console link** (`js/printer-link.js`): same-origin BroadcastChannel to VPI. Publishes a
  compact status (~1 Hz, connected tab only) and executes console requests (run, stop, Stop & Drain,
  All Modes Off, vacuum/recirc/fluid-target/max-heater setpoints, smooth temperature control) only
  while "Allow printer console control" is on, through `executeConsoleCommand` (the buttons' own
  paths and interlocks; setpoints via the command allowlist). Every request is logged and acked. The
  switch resets on load and on disconnect.

## 2026-12-18

### Added
- **Run mode** (`js/ui-run-view.js`): a third presentation mode for printing. Operation keeps the KPI
  bar, System Control, Quick Setpoints (one per row), fluid temperature control and pumps/valves/
  floats, hides remote access, mode help, advanced setpoints, config files and heaters, and adds a
  sticky Live trends column: vacuum vs vacuum setpoint, and Weir / Weir OVF / input pump lanes, over
  5–60 min from the Trends sample buffer (`getChartData`).

## 2026-12-17

### Fixed
- **False frozen-screen stop.** The background link measured silence from the page's last reply and
  stopped pinging once it declared the page frozen. A stall of the link's own thread (no pings sent)
  therefore looked like a frozen page, and with no further pings the page could never answer, so the
  10-minute Frozen-screen stop sent All Modes Off while the page was healthy (incident log
  2026-12-17 18:56:52 `screen-frozen` → 19:06:43 `freeze-auto-stop`). Silence is now measured from
  the oldest unanswered ping, frozen requires ≥ 3 unanswered pings, and pinging continues while
  frozen.

## 2026-12-11 (c)

### Added
- **Fluid temperature control** (Operation card, `js/temp-control.js`, run by `js/serial-worker.js`).
  PI control of the fluid thermistor through the aux heater: every 5 s the background link sets
  `HeaterTemperature_SETPOINT = clamp(target + Kp·e + I, fluid reading, Max)`, rise-limited to
  10 °C/min with conditional-integration anti-windup, and keeps `Temperature_SETPOINT` at the
  current fluid reading so R17's 15 s step sees zero error. Max Heater Temp remains R17's hard aux
  cutoff. Invalid fluid/aux reading → heater target 20 °C. Turning it off restores
  `Temperature_SETPOINT` to the operator target. Simulated plant (20 s sensor lag): overshoot
  0.5 °C vs 3.2 °C for R17 alone, settled ±0.1 °C. Settings persist per browser.

### Changed
- The aux heater ramp test is now a **heater-only unit test** (`createHeaterRecorder`): it never
  starts Run or sends setpoints (R17 only powers the aux heater in Run with the recirculation pump
  running). The operator powers the heater externally and marks ON/OFF; it records the aux sensor and
  reports baseline noise, response delay, heating rate, peak, rise after OFF and cooling rate, with
  an alarm-limit warning.

## 2026-12-11 (b)

### Added
- **Aux heater ramp test** in Commissioning → Heater check (`js/aux-ramp-test.js`). Pins
  `TemperatureMAX`, `Temperature` and `HeaterTemperature` setpoints to a test limit (R17's clamp then
  holds the aux heater target there), starts Run if needed, charts aux reading/relay/fluid, and
  reports response delay, heating rate, time to limit, overshoot, cycling and baseline noise. Stops
  heating (Run OFF) if the relay is on 60 s with < 1 °C rise, the reading exceeds the limit by 5 °C,
  any reading is 999, Run drops, or time runs out; restores the previous setpoints.
- `js/temperature-roles.js`: one description of every temperature reading and setpoint, used on
  Operation tiles and setpoint tooltips, Live I/O, Settings and Heater check.

### Changed
- Main heater system and fluid thermocouple input are labeled as not used on this machine; the main
  heater now defaults to not installed. Quick Setpoints include Max Heater Temp next to the fluid
  target; Heater Temp is labeled auto-adjusted.

## 2026-12-11

### Fixed
- `FIRMWARE_SPEC_R17.md` §6 rewritten from disassembly of `Do_Read_Sensors`, `Do_Heater_Control` and
  `Do_Heater_Watchdog`. The main SSR follows `FluidTemperature` vs `Temperature_SETPOINT` (main TC is only
  the max cutoff); the aux SSR follows `AUXHeaterTemperature` (analog input 2, linear scale) vs
  `HeaterTemperature_SETPOINT`, which a 15 s outer loop adjusts from the fluid error; the fluid reading
  prefers a detected fluid thermocouple over the thermistor; a 10 s continuous main-heater-on trip applies
  when `Heater_SETUP` is 1. Heater check panel wording updated to match.

### Added
- **Heater check** panel on Commissioning (read-only, `js/heater-check.js` + `js/ui-heater-check.js`).
  Shows raw heater readings even for GUI-muted heaters, a baseline/Δ view to identify which input
  each physical sensor is wired to, a log of every heater relay switch with all temperatures and
  setpoints, and a per-relay finding of which sensor/setpoint pair explains its switching. Flags
  heater-setpoint changes the GUI did not command (possible fluid outer loop) and explains the HTC
  case: main heater thermocouple input at 999 keeps the main heater relay off in R17.
- **Stop & Drain** button on Operation. Sends `Run_MODE` OFF, waits until Run and the vacuum pump
  read back OFF and 15 s have passed since the confirmed stop (covering R17's ~5 s and ~14 s
  shutdown timers), then requests `Drain_MODE` ON through the normal confirmed-mode path (so the
  Drain GUI auto-off still applies). Clicking it again, Run, All Modes Off, Drain OFF, or a lost
  connection cancels it; if the stop is not confirmed within 60 s, Drain is not started.

## 2026-12-10

### Fixed
- A frozen IDS page (plain grey screen) stopped the 1 s telemetry poll, so the controller timed
  out and shut off. The Web Serial link now runs in a dedicated worker (`js/serial-worker.js`) and
  keeps polling while the page is frozen. Browsers without Web Serial in workers fall back to the
  previous in-page link.
- Reconnect after a USB drop no longer alternates with "The port is already open": the port is
  now fully released (reader cancelled, read loop finished) before `close()`.
- Reconnect attempts are sampled in the incident log so a long outage cannot evict the 500-entry
  history.
- A Chrome prerender of the page could take over the heartbeat marker and silently stop the live
  session's heartbeat; prerenders are now ignored and a stale marker is reclaimed.

### Added
- **Frozen-screen stop** setting on Operation (default 10 min, or Never): if the page stays
  frozen that long, the background link sends All Modes Off because no one can see alarms.
- Incident log records `screen-frozen`, `screen-recovered`, `freeze-auto-stop`,
  `main-thread-stall` (freezes of 2 s or more), `memory-high`, and page memory in every heartbeat.
- Trend charts skip redraws while the page is hidden and catch up when it is shown.

## 2026-11-19

### Added
- Persistent **System & USB incident log** on Debug, retained in browser storage across restarts
  and exportable as JSON for IT diagnosis.
- A 15-second durable heartbeat that allows the next launch to identify a previous session that
  ended without a normal page exit. The log reports the last heartbeat, last telemetry time,
  connection state, and page visibility without claiming that software can directly observe a
  power loss after power has already been removed.
- Detailed USB removal/return, stale-telemetry, serial read/write failure, reconnect-attempt,
  browser hide/freeze/resume, two-minute-or-longer execution gaps, and normal page-exit records.

## 2026-07-30

### Fixed
- Restored computer pairing as a prominent, always-visible **Remote access** row on Operation,
  without removing the full pairing workflow from Settings.
- Added deployment checks for both pairing surfaces and their create, connect, and leave-session
  handlers so a visual cleanup cannot silently remove pairing again.

## 2026-07-29

### Added
- Persistent per-SystemID **observed pump usage** for the six firmware-reported pumps,
  including runtime and observed start counts. The collapsed Debug table excludes simulation
  and replay data and never infers runtime across stale telemetry or disconnects.

### Changed
- Reordered the primary tabs to match the operator workflow: **Operation**, **Trends**,
  **Event Log**, **Live I/O**, **Debug**, **Settings**, **Commissioning**, then **Ink Check**.

## 2026-07-23

### Added
- **What's new** dropdown in the header, backed by a human-readable in-app changelog
  (`js/changelog.js`); a small badge appears after each update until viewed.
- Global **Simple / Pro** dashboard switch in the header.
- Per-chart show/hide toggles on the Trends tab (Temperature, Pressure / Vacuum, Floats & State).
- Commissioning **Skip test** and **Start over** controls.

### Changed
- Serial now **auto-reconnects** after an unexpected controller disconnect, resuming telemetry
  only (no commands are re-sent); manual Disconnect cancels it.
- Connect sends an immediate telemetry poll so readouts populate right away.
- The printhead inlet/return dual-pressure feature is hidden everywhere unless enabled in Settings.
- Commissioning float checks are observational (floats are not manually forced).
- The "Recirc Drive" control keeps the old **Flow** name alongside it.

### Fixed
- Commissioning page no longer glitches every second (structural re-render only; live values and the
  evidence chart update in place).
- A heater/HTC alarm from a channel marked not-installed is reliably suppressed and no longer blocks
  the guided commissioning tests.
- The pressure tile is labeled "not measured in R17" (the NANO 700 has no pressure sensor) so its 0
  reading is not mistaken for a fault.
- The remote viewer no longer shows a heater alarm that is suppressed on the main dashboard, and it now
  shows only the live machine — older/stale device records collapse behind a toggle, and the card is
  status-first with pump/valve/float detail behind a "Show details" toggle.

## 2026-07-22

### Added
- A dedicated **Debug** page with system health summaries, filterable raw telemetry,
  automatic findings, recent command/event history, guarded raw JSON commands, and the
  secret-free diagnostic export.
- A first-pass animated plumbing map for Run, Purge, Flush, Drain, and Bypass. Live mode
  highlighting follows controller state; disconnected preview buttons never send commands.
  Unverified physical hose paths remain dashed and explicitly labeled for lab tracing.
- Firmware-backed operating-mode guide with verified R17 output maps, prominent uncertainty
  warnings for unverified plumbing, live readback highlighting, and a persistent Bypass alert.
- A controlled **All Modes Off** command that requests Run, Purge, Flush, Drain, and Bypass
  OFF and reports whether each command is acknowledged by controller telemetry.
- Compact clock badges for Run startup/wind-down, Flush, reboot, commissioning waits/dwells,
  and the 30-minute remote-control safety latch.
- Secret-free diagnostic bundle export with recent raw telemetry, command/connection history,
  UI/firmware context, and basic anomaly findings.
- Persistent Settings toggles for Main and AUX heater installation. Marking an unplugged
  channel unused hides its readbacks/trends and suppresses a generic HTC fault only when
  live temperature telemetry clearly identifies that channel as the source.
- Integrated commissioning automation directly into the step-by-step test wizard. Circuit
  tests now show animated phase progress, live readback plots, safety interlocks, automatic
  electronic analysis, and linked physical-confirmation results; alert delivery tests now
  run from their matching guided steps.
- Per-category test-fire buttons for Weir overflow, Supply overflow, firmware alarms,
  controller disconnects, and stale telemetry. Test events use normal Slack/ntfy delivery
  without changing live incident state or suppressing a subsequent real alert.
- Safety-gated automated commissioning checks for Flush, Drain, Bypass, and an optional
  Run/vacuum-response sequence, with live readback evaluation and an operator stop control.
- Unit coverage for command allowlisting, alarm gating, readback matching, shutdown command
  generation, test selection, and vacuum-response evaluation.

### Fixed
- Removed the always-visible R17 warning grid from Operation. Detailed mode behavior and
  limitations now live behind expandable sections on Debug.
- Replaced unexplained `ACK ON/OFF` pills with transient **Sending…** and **No response**
  feedback. Normal confirmed state is conveyed by the ON/OFF control itself and plain-language
  status text.
- Mode buttons now distinguish requested commands from firmware-acknowledged state instead of
  immediately presenting an optimistic local selection as live hardware state.
- Purge, Flush, and Drain are mutually exclusive in the web UI; Bypass requires an explicit
  persistent-mode confirmation.
- Drain commissioning now verifies the actual compiled R17 outputs: drain pump plus both
  manifold valves. It no longer incorrectly expects the separate drain valve to turn on.
- Flush commissioning detects the known R17 timer-reset failure and returns an explicit
  firmware defect instead of a vague timeout or an unsafe automatic retry.
- Operator-facing `Flow_SETPOINT` labels now say **Recirculation Drive** because R17 uses the
  value as pump drive and does not report measured flow.
- GitHub Pages now assigns one deployment version to every nested JavaScript import and the
  main stylesheet, preventing a fresh entry point from loading stale Settings modules.
- Commissioning now requires a known clear alarm status and stops on alarms, disconnects,
  timeouts, failures, or operator aborts, then requests the all-modes-OFF baseline.

## 2026-02-18

### Added
- New **Ink Check** tab with:
  - per-sample logging (family, nominal wt%, known volume, measured mass, bottle volume, notes, baseline flag)
  - family-scoped analysis and filtering
  - trend chart for sample density and IPA add-back
  - bottle-basis IPA add-back KPIs
  - in-the-moment aliquot reconstitution calculator
  - reminder banner/modal with snooze
- Persistent cross-platform ink-history storage via Electron IPC:
  - auto-load / auto-save default JSON in app user-data folder
  - explicit `Load Stored`, `Save Stored`, `Import JSON`, `Export JSON` controls
- Technical reference document: `INK_CHECK_TECHNICAL_SHEET.md`.
- Generated validation dataset: `ink-check-sample-data-2weeks.json`.
- Heater visibility module and related integration (`js/heater-visibility.js`).
- Nominal config module and packaged nominal config support (`js/nominal-config.js`, `nominal-config.json`).
- Vacuum scaling helper module (`js/vacuum-scale.js`).

### Changed
- Operation tab:
  - improved setpoint/config workflows including robust `Send All`
  - config status/progress feedback and better load/send copy
  - mode controls/tooltips aligned with firmware behavior
  - service mode control removed from UI when not operationally meaningful
- Error handling UX:
  - active error card now supports explicit dismissal workflow
  - improved no-active-error visual state and messaging
- Heater handling UX:
  - hide/show controls for heaters
  - KPI tile ordering and disabled presentation behavior
  - heater-linked alarm suppression behavior aligned to selected visibility logic
- Trending charts:
  - clearer axes/units/legend behavior
  - pressure/vacuum axis visibility synced to enabled traces
  - polling interval control added with nominal reset
- App wiring:
  - tab/module bootstrapping updated for new features
  - preload/main IPC surface expanded for persistence/import/export

### Fixed
- `Send All` reliability issues and delayed/unclear response behavior.
- Config load glitches where selected file state was not stable across repeated loads.
- Startup dimmed-screen/backdrop issues caused by hidden-tab modals.
- Error suppression edge cases for unrelated heaters.
- Several robustness issues around state synchronization across tabs, charts, and operation controls.

### Data Model / Compatibility
- Ink history JSON now stores versioned payloads and normalizes loaded content.
- Family-scoped fields are supported directly:
  - `inkFamily`
  - `nominalCarbonWtPctAtSample`
- Import path accepts wrapped payload (`{version, state}`) and normalized state content.
