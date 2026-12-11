/* ===== ui-heater-check.js — Commissioning "Heater check" panel =====
   Read-only: shows raw heater readings (even for heaters muted in the GUI), logs every heater relay
   switch with all temperatures at that moment, and reports which sensor each relay follows.
   Logic lives in js/heater-check.js. */

import store from './state.js';
import {
  HEATER_SENSORS, HEATER_RELAYS, HEATER_SETPOINT_KEYS, HEATER_SETUP_KEYS,
  createHeaterLog, analyzeRelay, unpromptedSetpointChanges, sensorMovement, readTemperature, heaterDiagnosis
} from './heater-check.js';

const log = createHeaterLog();
let baseline = null;
let root = null;
let dirty = true;

export function initHeaterCheck(container) {
  root = container;
  if (!root) return;
  root.innerHTML = shell();
  root.addEventListener('click', event => {
    const action = event.target.closest('[data-heater-action]')?.dataset.heaterAction;
    if (action === 'mark') { baseline = { ...store.data }; render(); }
    if (action === 'clear') { log.clear(); baseline = null; render(); }
    if (action === 'export') exportLog();
  });
  store.on('data', data => { log.ingest(data, Date.now()); dirty = true; });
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
      <p class="small text-muted mb-2">Read-only: sends nothing to the controller. Shows raw readings even for heaters muted in the GUI. Every heater relay switch is logged with all temperatures at that moment, and the panel works out which sensor each relay is following. Logging runs from page load.</p>
      <div id="heater-check-diagnosis"></div>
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
    return `<tr class="${moved ? 'table-warning' : ''}"><td>${sensor.label}<div class="text-muted" style="font-size:0.7rem">${sensor.key}</div></td>
      <td class="${reading.fault ? 'text-danger fw-semibold' : ''}">${reading.fault ? '999 (fault / open)' : reading.value === null ? '—' : `${reading.value.toFixed(1)} °C`}</td>
      <td>${baseline ? delta : ''}</td></tr>`;
  }).join('');
  const relayRows = HEATER_RELAYS.map(relay => {
    const value = current[relay.key];
    const on = Number(value) === 1;
    return `<tr><td>${relay.label}<div class="text-muted" style="font-size:0.7rem">${relay.key}</div></td><td class="${on ? 'text-success fw-semibold' : ''}">${value === undefined ? '—' : on ? 'ON' : 'OFF'}</td><td></td></tr>`;
  }).join('');
  const otherRows = [...HEATER_SETPOINT_KEYS, ...HEATER_SETUP_KEYS, 'Run_MODE']
    .map(key => `<tr><td>${humanize(key)}<div class="text-muted" style="font-size:0.7rem">${key}</div></td><td>${current[key] === undefined ? '—' : escapeHtml(current[key])}</td><td></td></tr>`).join('');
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

function setHtml(id, html) { const el = document.getElementById(id); if (el) el.innerHTML = html; }
function humanize(key) { return String(key).replace(/_(STATE|MODE|SETPOINT|SETUP)$/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ') + (/_SETPOINT$/.test(key) ? ' setpoint' : ''); }
function escapeHtml(value) { const div = document.createElement('div'); div.textContent = String(value ?? ''); return div.innerHTML; }
