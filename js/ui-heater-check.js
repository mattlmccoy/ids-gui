/* ===== ui-heater-check.js — Commissioning "Heater check" panel =====
   Read-only: shows raw heater readings (even for heaters muted in the GUI), logs every heater relay
   switch with all temperatures at that moment, and reports which sensor each relay follows.
   Logic lives in js/heater-check.js. */

import store from './state.js';
import {
  HEATER_SENSORS, HEATER_RELAYS, HEATER_SETPOINT_KEYS, HEATER_SETUP_KEYS,
  createHeaterLog, analyzeRelay, unpromptedSetpointChanges, sensorMovement, readTemperature, heaterDiagnosis
} from './heater-check.js';
import { planAuxRamp, createRampMonitor } from './aux-ramp-test.js';
import { temperatureRole, UNUSED_HARDWARE_SUMMARY } from './temperature-roles.js';
import { send } from './transport.js';
import { confirm } from './ui-dialogs.js';
import { activeMaintenanceMode, MODE_DEFINITIONS } from './mode-control.js';

const log = createHeaterLog();
let baseline = null;
let root = null;
let dirty = true;
let ramp = null; // { plan, monitor, status: 'running' | 'ending' | 'finished', state, notes[] }

export function initHeaterCheck(container) {
  root = container;
  if (!root) return;
  root.innerHTML = shell();
  root.addEventListener('click', event => {
    const action = event.target.closest('[data-heater-action]')?.dataset.heaterAction;
    if (action === 'mark') { baseline = { ...store.data }; render(); }
    if (action === 'clear') { log.clear(); baseline = null; render(); }
    if (action === 'export') exportLog();
    if (action === 'ramp-start') void startRamp();
    if (action === 'ramp-stop' && ramp?.status === 'running') void endRamp(ramp.monitor.abort('Stopped by the operator.'));
    if (action === 'ramp-export') exportRamp();
  });
  store.on('data', data => {
    log.ingest(data, Date.now());
    if (ramp?.status === 'running') {
      const state = ramp.monitor.update(data, Date.now());
      ramp.state = state;
      if (state.outcome) void endRamp(state);
    }
    dirty = true;
  });
  store.on('connection', connection => {
    if (ramp?.status === 'running' && connection !== 'CONNECTED' && !store.simulationActive) {
      ramp.state = ramp.monitor.abort('Connection lost during the test.');
      ramp.status = 'finished';
      ramp.notes.push('Could not restore setpoints or stop Run: the controller may still be heating toward the test limit (it is capped there by Max Heater Temp). Check the machine.');
      dirty = true;
    }
  });
  store.on('command-sent', command => log.noteCommand(command, Date.now()));
  // Refresh at most once a second, and only while the panel is on screen.
  setInterval(() => { if (dirty && root.offsetParent) render(); }, 1000);
  render();
}

function shell() {
  return `<div class="dash-card accent-orange" id="heater-check-card">
    <div class="card-header d-flex justify-content-between align-items-center">
      <span><i class="bi bi-thermometer-half me-1"></i>Heater check: what is controlling what</span>
      <span class="d-flex gap-2">
        <button class="btn btn-sm btn-outline-primary" data-heater-action="mark" title="Remember current readings, then warm or unplug one sensor">Mark baseline</button>
        <button class="btn btn-sm btn-outline-secondary" data-heater-action="clear">Clear log</button>
        <button class="btn btn-sm btn-outline-secondary" data-heater-action="export">Export JSON</button>
      </span>
    </div>
    <div class="card-body">
      <p class="small text-muted mb-2">Read-only, except the aux heater ramp test below, which runs only when you start it. Shows raw readings even for heaters muted in the GUI. Every heater relay switch is logged with all temperatures at that moment, and the panel works out which sensor each relay is following. Logging runs from page load.</p>
      <div class="small mb-2"><strong>On this machine:</strong> the fluid thermistor after the printheads is controlled by the small inline aux heater, capped by Max Heater Temp. ${UNUSED_HARDWARE_SUMMARY}</div>
      <div id="heater-check-diagnosis"></div>
      <div class="border rounded p-3 mb-3" id="heater-ramp-card">
        <div class="d-flex flex-wrap align-items-end gap-2 mb-2">
          <div class="me-auto"><div class="fw-semibold"><i class="bi bi-graph-up-arrow me-1"></i>Aux heater ramp test</div>
            <div class="small text-muted">Heats the aux heater up to a test limit and records the aux reading as it climbs. Sets Max Heater, Fluid Temp and Heater Temp to the limit, starts Run if needed, and puts everything back afterwards.</div></div>
          <label class="small">Test limit °C<input type="number" id="heater-ramp-limit" class="form-control form-control-sm" min="20" max="100" step="1" style="width:90px"></label>
          <label class="small">Max time (min)<input type="number" id="heater-ramp-minutes" class="form-control form-control-sm" min="2" max="30" step="1" value="10" style="width:90px"></label>
          <button class="btn btn-sm btn-warning" data-heater-action="ramp-start" id="heater-ramp-start"><i class="bi bi-fire me-1"></i>Start ramp test</button>
          <button class="btn btn-sm btn-danger" data-heater-action="ramp-stop" id="heater-ramp-stop" disabled><i class="bi bi-stop-fill me-1"></i>Stop</button>
          <button class="btn btn-sm btn-outline-secondary" data-heater-action="ramp-export" id="heater-ramp-export" disabled>Export</button>
        </div>
        <div id="heater-ramp-status" class="small"></div>
      </div>
      <div class="row g-3">
        <div class="col-xl-5"><div id="heater-check-live"></div></div>
        <div class="col-xl-7"><div id="heater-check-findings"></div></div>
      </div>
      <div id="heater-check-log" class="mt-3"></div>
      <details class="mt-3 small"><summary>How R17 controls the heaters, and how to test</summary>
        <ul class="mt-2 mb-2">
          <li><strong>Main relay:</strong> ON while the fluid reading is below the Temperature setpoint; the main heater thermocouple is only the max-temperature cutoff (999 = open always cuts it off).</li>
          <li><strong>Aux relay:</strong> ON while the aux heater reading is below the Heater Temperature setpoint. Every 15 s, while the fluid is steady, R17 adds (fluid setpoint − fluid reading) to the Heater Temperature setpoint, kept between the fluid setpoint and the max.</li>
          <li><strong>Fluid reading:</strong> the fluid thermocouple if one is detected, otherwise the thermistor (see FluidThermocouple / FluidThermistor below; they are detected, not settings).</li>
          <li>Both relays are only driven in Run, 15 s after start, with the recirculation pump running, and each is cut off above the max temperature.</li>
        </ul>
        <ol class="mb-0">
          <li><strong>Which input is which sensor:</strong> with Run off, click <em>Mark baseline</em>, then warm one sensor (or unplug it). The live table highlights which reading moved.</li>
          <li><strong>Aux heater test:</strong> set Temperature MAX to a safe cap for the heater, set the fluid Temperature setpoint a few degrees above the fluid reading, then Run. The aux relay should switch ON and the aux reading should rise.</li>
          <li><strong>Confirm:</strong> let it cycle several times. The findings should say the aux relay follows the aux heater reading against the Heater Temperature setpoint, and list the setpoint changes R17 makes on its own.</li>
        </ol>
      </details>
    </div>
  </div>`;
}

function render() {
  if (!root) return;
  dirty = false;
  const snap = log.snapshot();
  const current = store.data || {};
  setHtml('heater-check-diagnosis', renderDiagnosis(current));
  renderRamp(current);
  setHtml('heater-check-live', renderLive(current));
  setHtml('heater-check-findings', renderFindings(snap));
  setHtml('heater-check-log', renderLog(snap));
}

function renderDiagnosis(current) {
  const findings = heaterDiagnosis(current);
  return findings.map(finding => `<div class="alert alert-${finding.level} py-2 small mb-2">${escapeHtml(finding.text)}</div>`).join('');
}

function renderLive(current) {
  const movement = baseline ? sensorMovement(baseline, current) : null;
  const tempRows = HEATER_SENSORS.map(sensor => {
    const reading = readTemperature(current[sensor.key]);
    const row = movement?.rows.find(item => item.key === sensor.key);
    const moved = movement?.largest?.key === sensor.key;
    const delta = row?.delta !== null && row?.delta !== undefined ? `${row.delta >= 0 ? '+' : ''}${row.delta.toFixed(1)}` : row?.becameFault ? 'now 999' : '—';
    return `<tr class="${moved ? 'table-warning' : temperatureRole(sensor.key)?.unused ? 'text-muted' : ''}"><td>${roleLabel(sensor.key, sensor.label)}</td>
      <td class="${reading.fault ? 'text-danger fw-semibold' : ''}">${reading.fault ? '999 (fault / open)' : reading.value === null ? '—' : `${reading.value.toFixed(1)} °C`}</td>
      <td>${baseline ? delta : ''}</td></tr>`;
  }).join('');
  const relayRows = HEATER_RELAYS.map(relay => {
    const value = current[relay.key];
    const on = Number(value) === 1;
    return `<tr class="${temperatureRole(relay.key)?.unused ? 'text-muted' : ''}"><td>${roleLabel(relay.key, relay.label)}</td><td class="${on ? 'text-success fw-semibold' : ''}">${value === undefined ? '—' : on ? 'ON' : 'OFF'}</td><td></td></tr>`;
  }).join('');
  const otherRows = [...HEATER_SETPOINT_KEYS, ...HEATER_SETUP_KEYS, 'Run_MODE']
    .map(key => `<tr class="${temperatureRole(key)?.unused ? 'text-muted' : ''}"><td>${roleLabel(key, humanize(key))}</td><td>${current[key] === undefined ? '—' : escapeHtml(current[key])}</td><td></td></tr>`).join('');
  const movedNote = movement
    ? movement.largest ? `<div class="small mb-1">Largest change since baseline: <strong>${movement.largest.label}</strong> (${movement.largest.delta >= 0 ? '+' : ''}${movement.largest.delta.toFixed(1)} °C).</div>`
      : movement.faults.length ? `<div class="small mb-1">Newly reading 999 since baseline: <strong>${movement.faults.map(row => row.label).join(', ')}</strong>.</div>`
        : '<div class="small text-muted mb-1">No reading has moved 1 °C since the baseline yet.</div>'
    : '';
  return `${movedNote}<table class="table table-sm small mb-0"><thead><tr><th>Reading</th><th>Now</th><th>${baseline ? 'Δ since baseline' : ''}</th></tr></thead>
    <tbody>${tempRows}${relayRows}${otherRows}</tbody></table>`;
}

function renderFindings(snap) {
  const minutes = snap.firstAt && snap.lastAt ? ((snap.lastAt - snap.firstAt) / 60_000).toFixed(1) : '0';
  const relayHtml = HEATER_RELAYS.map(relay => {
    const result = analyzeRelay(snap.relayEvents, relay.key);
    let headline;
    if (result.verdict === 'no-switching') headline = `<strong>${relay.label}</strong> has not switched in this log (${minutes} min).`;
    else if (result.verdict === 'identified') headline = `<strong>${relay.label}</strong> follows <strong>${result.best.label}</strong> against ${humanize(result.best.setpointKey)}: ${result.best.consistent} of ${result.best.usable} switches match${result.best.cutoffs ? `, ${result.best.cutoffs} at the max-temperature cutoff` : ''}.`;
    else if (result.verdict === 'unclear') headline = `<strong>${relay.label}</strong>: no single sensor explains its switching. It may be following something else, or the setpoints changed mid-log.`;
    else headline = `<strong>${relay.label}</strong>: ${result.switches} switch${result.switches === 1 ? '' : 'es'} so far; at least 4 control switches are needed.`;
    const rows = result.candidates.map(candidate => `<tr><td>${candidate.label}</td><td>${candidate.usable ? `${candidate.consistent}/${candidate.usable}` : 'no usable readings'}</td><td>${candidate.medianDistance === null ? '—' : `${candidate.medianDistance.toFixed(1)} °C`}</td></tr>`).join('');
    return `<div class="mb-3"><div class="small mb-1">${headline}${result.runStops ? ` <span class="text-muted">(${result.runStops} switch-off${result.runStops === 1 ? '' : 's'} from Run stopping ignored)</span>` : ''}</div>
      ${result.switches ? `<table class="table table-sm small mb-0"><thead><tr><th>If it followed…</th><th>Switches explained</th><th>Typical distance from setpoint at switch</th></tr></thead><tbody>${rows}</tbody></table>` : ''}</div>`;
  }).join('');
  const unprompted = unpromptedSetpointChanges(snap.setpointChanges);
  const outerLoop = unprompted.length
    ? `<div class="alert alert-warning py-2 small mb-0"><strong>Heater setpoint changed ${unprompted.length} time${unprompted.length === 1 ? '' : 's'} without a GUI command.</strong> Expected while heating: R17 adds the fluid error to it every 15 s while the fluid is steady. Latest: ${unprompted.at(-1).from} → ${unprompted.at(-1).to} °C with fluid at ${unprompted.at(-1).fluid ?? '—'} °C (setpoint ${unprompted.at(-1).fluidSetpoint ?? '—'} °C).</div>`
    : `<div class="small text-muted">No heater-setpoint changes without a GUI command in ${minutes} min of log${snap.setpointChanges.length ? ` (${snap.setpointChanges.length} commanded)` : ''}.</div>`;
  return `${relayHtml}<div class="small fw-semibold mb-1">Fluid outer loop</div>${outerLoop}`;
}

function renderLog(snap) {
  const events = snap.relayEvents.slice(-15).reverse();
  if (!events.length) return '<div class="small text-muted">No heater relay switches recorded yet.</div>';
  const label = key => HEATER_RELAYS.find(relay => relay.key === key)?.label || key;
  const temp = value => (value === null || value === undefined ? '—' : value === 999 ? '999' : value.toFixed(1));
  const rows = events.map(event => `<tr><td>${new Date(event.at).toLocaleTimeString()}</td><td>${label(event.relay)}</td>
    <td class="${event.on ? 'text-success' : ''}">${event.on ? 'ON' : 'OFF'}</td>
    <td>${temp(event.temps.FluidTemperature_STATE)}</td><td>${temp(event.temps.MainHeaterTemperature_STATE)}</td><td>${temp(event.temps.AUXHeaterTemperature_STATE)}</td>
    <td>${event.setpoints.Temperature_SETPOINT ?? '—'} / ${event.setpoints.HeaterTemperature_SETPOINT ?? '—'} / ${event.setpoints.TemperatureMAX_SETPOINT ?? '—'}</td>
    <td>${event.run === 1 ? 'Run' : event.run === 0 ? 'Stopped' : '—'}</td></tr>`).join('');
  return `<div class="small fw-semibold mb-1">Latest relay switches (${snap.relayEvents.length} logged)</div>
    <div class="table-responsive"><table class="table table-sm small mb-0"><thead><tr><th>Time</th><th>Relay</th><th></th><th>Fluid</th><th>Main TC</th><th>Aux TC</th><th>Fluid / heater / max setpoint</th><th>Mode</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function exportLog() {
  const snap = log.snapshot();
  const payload = {
    schema: 'ids-heater-check-v1',
    exportedAt: new Date().toISOString(),
    systemId: store.data?.SystemID || null,
    current: Object.fromEntries([...HEATER_SENSORS.map(s => s.key), ...HEATER_RELAYS.map(r => r.key), ...HEATER_SETPOINT_KEYS, ...HEATER_SETUP_KEYS, 'Run_MODE', 'AlarmStatus'].map(key => [key, snap.current[key] ?? null])),
    analysis: HEATER_RELAYS.map(relay => analyzeRelay(snap.relayEvents, relay.key)),
    diagnosis: heaterDiagnosis(snap.current),
    relayEvents: snap.relayEvents,
    setpointChanges: snap.setpointChanges
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `ids-heater-check-${new Date().toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z')}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/* ---------- Aux heater ramp test ---------- */

async function startRamp() {
  if (ramp?.status === 'running' || ramp?.status === 'ending') return;
  const connected = store.connection === 'CONNECTED' || store.simulationActive;
  if (!connected) { rampMessage('Connect to the controller first.'); return; }
  const limit = Number(document.getElementById('heater-ramp-limit')?.value);
  const minutes = Math.max(2, Math.min(30, Number(document.getElementById('heater-ramp-minutes')?.value) || 10));
  const plan = planAuxRamp(store.data || {}, limit);
  if (!plan.ok) { rampMessage(plan.errors.join(' ')); return; }
  const maintenance = activeMaintenanceMode(store.data || {});
  if (!plan.runWasOn && maintenance) { rampMessage(`${MODE_DEFINITIONS[maintenance].label} is active. Turn it off before starting Run for the test.`); return; }
  const ok = await confirm('Aux heater ramp test',
    `<p class="mb-1"><strong>This heats the aux heater to ${limit} °C.</strong> It sets Max Heater Temp, Fluid Temp and Heater Temp to ${limit} °C${plan.runWasOn ? '' : ' and starts Run'}. R17 starts heating 15 s into Run, only while the recirculation pump runs.</p>` +
    '<p class="mb-1">It stops heating (Run OFF) if the aux reading does not rise within 60 s of the relay turning on, goes 5 °C over the limit, reads 999, or the time runs out. Your setpoints are restored at the end.</p>' +
    '<p class="text-warning mb-0">Stay at the machine. The aux reading is the aux heater\'s only over-temperature cutoff in R17; make sure it is on the heater.</p>',
    'Start heating', 'btn-warning');
  if (!ok) return;

  ramp = { plan, monitor: createRampMonitor(limit, { timeoutMs: minutes * 60_000 }), status: 'running', state: null, notes: [], startedAt: Date.now() };
  store.log('command', `Aux heater ramp test started (limit ${limit} °C)`);
  for (const command of plan.commands) {
    if (!await send(JSON.stringify(command))) { await endRamp(ramp.monitor.abort(`Could not send ${Object.keys(command)[0]}.`)); return; }
  }
  if (!plan.runWasOn && !await send('{"Run_MODE":"1"}')) { await endRamp(ramp.monitor.abort('Could not start Run.')); return; }
  dirty = true;
}

async function endRamp(state) {
  if (!ramp || ramp.status !== 'running') return;
  ramp.status = 'ending';
  ramp.state = state;
  const aborted = state.outcome?.status === 'aborted';
  // An abort means heating may be unsafe: Run OFF is the only R17 command that forces the aux relay off.
  if (aborted || !ramp.plan.runWasOn) {
    if (!await send('{"Run_MODE":"0"}')) ramp.notes.push('Could not send Run OFF. Stop the machine locally.');
  }
  for (const [key, value] of Object.entries(ramp.plan.restore)) {
    if (!await send(JSON.stringify({ [key]: value }))) ramp.notes.push(`Could not restore ${key} to ${value}.`);
  }
  if (aborted && ramp.plan.runWasOn) ramp.notes.push('Run was on before the test and has been turned OFF because the test stopped early.');
  ramp.status = 'finished';
  store.log(aborted ? 'warning' : 'info', `Aux heater ramp test ${aborted ? 'stopped' : 'finished'}: ${state.outcome?.reason || ''}`);
  dirty = true;
}

function rampMessage(text) {
  ramp = ramp?.status === 'running' ? ramp : { status: 'message', message: text };
  if (ramp.status === 'message') ramp.message = text;
  dirty = true;
  render();
}

function renderRamp(current) {
  const limitInput = document.getElementById('heater-ramp-limit');
  if (limitInput && !limitInput.value) {
    const aux = readTemperature(current.AUXHeaterTemperature_STATE).value;
    if (aux !== null) limitInput.value = String(Math.min(100, Math.max(25, Math.round(aux + 10))));
  }
  const running = ramp?.status === 'running' || ramp?.status === 'ending';
  const startButton = document.getElementById('heater-ramp-start');
  if (startButton) startButton.disabled = running;
  const stopButton = document.getElementById('heater-ramp-stop');
  if (stopButton) stopButton.disabled = ramp?.status !== 'running';
  const exportButton = document.getElementById('heater-ramp-export');
  if (exportButton) exportButton.disabled = !ramp?.state;
  if (!ramp) { setHtml('heater-ramp-status', ''); return; }
  if (ramp.status === 'message') { setHtml('heater-ramp-status', `<div class="text-warning">${escapeHtml(ramp.message)}</div>`); return; }
  const state = ramp.state || ramp.monitor.state();
  const m = state.metrics;
  const phaseText = {
    starting: 'Setting setpoints and starting Run…',
    'waiting-for-relay': 'Run is on. Waiting for R17 to switch the aux relay on (15 s heater delay)…',
    heating: 'Heating toward the limit…',
    holding: 'At the limit. Watching the relay cycle…',
    done: 'Finished.',
    aborted: 'Stopped.'
  }[state.phase] || state.phase;
  const last = state.samples.at(-1);
  const fmt = (value, digits = 1, unit = '') => (value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(digits)}${unit}`);
  const outcome = state.outcome
    ? `<div class="alert alert-${state.outcome.status === 'done' ? 'success' : 'danger'} py-2 my-2">${escapeHtml(state.outcome.reason)}${ramp.notes.length ? `<br>${ramp.notes.map(escapeHtml).join('<br>')}` : ''}${ramp.status === 'finished' ? '<br><span class="text-muted">Setpoints restored.</span>' : ''}</div>`
    : '';
  setHtml('heater-ramp-status', `
    <div><strong>${escapeHtml(phaseText)}</strong> ${last ? `Aux ${fmt(last.aux, 1, ' °C')} · relay ${last.relay === 1 ? 'ON' : last.relay === 0 ? 'OFF' : '—'} · fluid ${fmt(last.fluid, 1, ' °C')} · ${fmt(m.durationS, 0, ' s')}` : ''}</div>
    ${outcome}
    ${rampChart(state.samples, m.limit)}
    <table class="table table-sm small mb-0 mt-2"><tbody>
      <tr><td>Start reading</td><td>${fmt(m.startAux, 1, ' °C')}</td><td>Peak</td><td>${fmt(m.peak, 1, ' °C')} (${m.overshootC === null ? '—' : `${m.overshootC >= 0 ? '+' : ''}${m.overshootC.toFixed(1)} °C vs limit`})</td></tr>
      <tr><td>Response after relay ON</td><td>${fmt(m.responseDelayS, 0, ' s')}</td><td>Heating rate</td><td>${fmt(m.heatingRateCPerMin, 1, ' °C/min')}</td></tr>
      <tr><td>Time to limit</td><td>${fmt(m.timeToLimitS, 0, ' s')}</td><td>Relay cycles at limit</td><td>${m.cyclesAtLimit}</td></tr>
      <tr><td>Reading noise before heating</td><td>${m.baselineNoiseC === null ? '—' : `±${m.baselineNoiseC.toFixed(1)} °C`}</td><td>Relay ON above limit</td><td>${m.relayOnAboveLimitSamples ? `<span class="text-danger">${m.relayOnAboveLimitSamples} samples</span>` : 'never'}</td></tr>
      <tr><td>Fluid (thermistor)</td><td colspan="3">${fmt(m.startFluid, 1, ' °C')} → ${fmt(m.endFluid, 1, ' °C')}</td></tr>
    </tbody></table>`);
}

function rampChart(samples, limit) {
  const points = samples.filter(sample => sample.aux !== null);
  if (points.length < 2) return '';
  const width = 640;
  const height = 170;
  const t0 = samples[0].at;
  const t1 = Math.max(samples.at(-1).at, t0 + 1000);
  const values = [...points.map(p => p.aux), ...samples.map(s => s.fluid).filter(v => v !== null), limit];
  const lo = Math.floor(Math.min(...values) - 1);
  const hi = Math.ceil(Math.max(...values) + 1);
  const x = at => ((at - t0) / (t1 - t0)) * (width - 40) + 35;
  const y = v => height - 18 - ((v - lo) / (hi - lo)) * (height - 28);
  const line = (key, color) => {
    const pts = samples.filter(s => s[key] !== null).map(s => `${x(s.at).toFixed(1)},${y(s[key]).toFixed(1)}`).join(' ');
    return pts ? `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2"/>` : '';
  };
  const relayBars = samples.map((s, i) => {
    if (s.relay !== 1) return '';
    const next = samples[i + 1]?.at ?? s.at + 1000;
    return `<rect x="${x(s.at).toFixed(1)}" y="${height - 14}" width="${Math.max(1, x(next) - x(s.at)).toFixed(1)}" height="8" fill="#f59e0b" opacity="0.8"/>`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" class="w-100 mt-2" style="max-height:200px" role="img" aria-label="Aux heater reading during the ramp test">
    <line x1="35" x2="${width - 5}" y1="${y(limit)}" y2="${y(limit)}" stroke="#ef4444" stroke-dasharray="5 4"/>
    <text x="${width - 8}" y="${y(limit) - 4}" text-anchor="end" font-size="10" fill="#ef4444">limit ${limit} °C</text>
    <text x="2" y="${y(hi) + 10}" font-size="10" fill="currentColor">${hi}°</text><text x="2" y="${y(lo)}" font-size="10" fill="currentColor">${lo}°</text>
    ${line('aux', '#f97316')}${line('fluid', '#3b82f6')}${relayBars}
    <text x="38" y="12" font-size="10" fill="#f97316">aux heater</text><text x="110" y="12" font-size="10" fill="#3b82f6">fluid</text><text x="150" y="12" font-size="10" fill="#f59e0b">relay ON</text>
  </svg>`;
}

function exportRamp() {
  if (!ramp?.state) return;
  const payload = {
    schema: 'ids-aux-ramp-test-v1',
    exportedAt: new Date().toISOString(),
    systemId: store.data?.SystemID || null,
    limit: ramp.plan?.limit,
    restoredSetpoints: ramp.plan?.restore,
    outcome: ramp.state.outcome,
    notes: ramp.notes,
    metrics: ramp.state.metrics,
    samples: ramp.state.samples
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `ids-aux-ramp-test-${new Date().toISOString().replaceAll(':', '-').replace(/\.\d{3}Z$/, 'Z')}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function roleLabel(key, fallback) {
  const role = temperatureRole(key);
  const name = role?.name || fallback;
  const tag = role?.unused ? ' <span class="badge text-bg-secondary">not used</span>' : '';
  return `${escapeHtml(name)}${tag}<div class="text-muted" style="font-size:0.7rem">${role ? escapeHtml(role.purpose) : key}</div>`;
}

function setHtml(id, html) { const el = document.getElementById(id); if (el) el.innerHTML = html; }
function humanize(key) { return String(key).replace(/_(STATE|MODE|SETPOINT|SETUP)$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ') + (/_SETPOINT$/.test(key) ? ' setpoint' : ''); }
function escapeHtml(value) { const div = document.createElement('div'); div.textContent = String(value ?? ''); return div.innerHTML; }
