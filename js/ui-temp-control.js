/* ===== ui-temp-control.js — Operation card for smooth fluid temperature control =====
   Settings only; the PI controller itself runs in the background serial link (js/temp-control.js,
   js/serial-worker.js) so it keeps working if this screen freezes. */

import store from './state.js';
import { getTempControlConfig, setTempControlConfig, getLinkMode } from './serial.js';
import { confirm } from './ui-dialogs.js';

let root = null;
let lastStatus = null;

export function initTempControl(container) {
  root = container;
  if (!root) return;
  const config = getTempControlConfig();
  root.innerHTML = `<div class="dash-card accent-orange">
    <div class="card-header d-flex justify-content-between align-items-center">
      <span><i class="bi bi-thermometer-sun me-1"></i> Fluid temperature control</span>
      <span class="badge text-bg-secondary" id="tc-badge">OFF</span>
    </div>
    <div class="card-body">
      <div class="d-flex flex-wrap align-items-end gap-3">
        <div class="form-check form-switch mb-1">
          <input class="form-check-input" type="checkbox" role="switch" id="tc-enabled" ${config.enabled ? 'checked' : ''}>
          <label class="form-check-label" for="tc-enabled">Smooth control with the aux heater</label>
        </div>
        <label class="small">Fluid target °C<input type="number" id="tc-target" class="form-control form-control-sm" min="15" max="69" step="1" value="${config.targetC}" style="width:90px"></label>
        <label class="small">Max heater °C<input type="number" id="tc-max" class="form-control form-control-sm" min="21" max="100" step="1" value="${config.maxC}" style="width:90px"></label>
        <button class="btn btn-sm btn-outline-primary" id="tc-apply">Apply</button>
      </div>
      <details class="small mt-2"><summary>Tuning</summary>
        <div class="d-flex flex-wrap gap-3 mt-2">
          <label>Kp (°C heater per °C error)<input type="number" id="tc-kp" class="form-control form-control-sm" min="0" max="20" step="0.5" value="${config.kp}" style="width:90px"></label>
          <label>Ki (per second)<input type="number" id="tc-ki" class="form-control form-control-sm" min="0" max="1" step="0.005" value="${config.ki}" style="width:90px"></label>
        </div>
        <div class="text-muted mt-1">Raise Kp for a faster warm-up, lower it if the fluid overshoots. Ki removes the last steady offset; lower it if the fluid slowly swings around the target.</div>
      </details>
      <div class="small mt-2" id="tc-status"></div>
      <div class="small text-muted mt-1 run-hide">Every 5 s the background link sets the aux heater target from the fluid thermistor error, rising at most 10 °C/min and never above Max heater. R17 still cuts the heater off above Max heater. While ON, this page manages the controller's Fluid Temp and Heater Temp setpoints. It needs this page open; if it closes, R17's own control takes over at the last fluid reading, still capped by Max heater.</div>
    </div>
  </div>`;
  root.querySelector('#tc-apply').addEventListener('click', () => void apply(root.querySelector('#tc-enabled').checked));
  root.querySelector('#tc-enabled').addEventListener('change', event => void apply(event.target.checked));
  store.on('temp-control', status => { lastStatus = status; render(); });
  // Changed from the printer console: show the new settings here too.
  store.on('temp-control-config', saved => {
    root.querySelector('#tc-enabled').checked = saved.enabled;
    root.querySelector('#tc-target').value = saved.targetC;
    root.querySelector('#tc-max').value = saved.maxC;
    if (!saved.enabled) lastStatus = null;
    render();
  });
  store.on('connection', render);
  render();
}

async function apply(enabled) {
  const next = {
    enabled,
    targetC: root.querySelector('#tc-target').value,
    maxC: root.querySelector('#tc-max').value,
    kp: root.querySelector('#tc-kp').value,
    ki: root.querySelector('#tc-ki').value
  };
  const wasEnabled = getTempControlConfig().enabled;
  if (enabled && !wasEnabled) {
    const preview = setPreview(next);
    const ok = await confirm('Fluid temperature control',
      `<p class="mb-1"><strong>The aux heater will heat the fluid to ${preview.targetC} °C, with the heater never above ${preview.maxC} °C.</strong></p>` +
      '<p class="mb-0">It heats only in Run with the recirculation pump running. Make sure Max heater is a temperature the ink and plumbing can safely sit against, and that the aux heater sensor is on the heater.</p>',
      'Start control', 'btn-warning');
    if (!ok) { root.querySelector('#tc-enabled').checked = false; return; }
  }
  const saved = setTempControlConfig(next);
  root.querySelector('#tc-enabled').checked = saved.enabled;
  root.querySelector('#tc-target').value = saved.targetC;
  root.querySelector('#tc-max').value = saved.maxC;
  root.querySelector('#tc-kp').value = saved.kp;
  root.querySelector('#tc-ki').value = saved.ki;
  if (!saved.enabled) lastStatus = null;
  store.log('info', saved.enabled
    ? `Fluid temperature control ON: target ${saved.targetC} °C, max heater ${saved.maxC} °C`
    : 'Fluid temperature control OFF: R17 controls the heater again');
  render();
}

function setPreview(config) {
  return { targetC: Number(config.targetC), maxC: Math.max(Number(config.targetC) + 1, Number(config.maxC)) };
}

function render() {
  if (!root) return;
  const config = getTempControlConfig();
  const badge = root.querySelector('#tc-badge');
  const status = root.querySelector('#tc-status');
  const connected = store.connection === 'CONNECTED';
  if (!config.enabled) {
    badge.className = 'badge text-bg-secondary';
    badge.textContent = 'OFF';
    status.innerHTML = '<span class="text-muted">Off: R17 controls the heater on its own (crude 15 s steps up to Max Heater Temp).</span>';
    return;
  }
  if (connected && getLinkMode() !== 'worker') {
    badge.className = 'badge text-bg-danger';
    badge.textContent = 'NOT RUNNING';
    status.innerHTML = '<span class="text-danger">This browser cannot run the background link, so smooth control is not running. Use current Chrome or Edge.</span>';
    return;
  }
  const state = lastStatus?.state || 'idle';
  badge.className = `badge ${state === 'controlling' ? 'text-bg-success' : state === 'fault' ? 'text-bg-danger' : 'text-bg-warning'}`;
  badge.textContent = state === 'controlling' ? 'CONTROLLING' : state === 'fault' ? 'FAULT' : 'ON · WAITING';
  status.innerHTML = lastStatus
    ? `<span class="${state === 'fault' ? 'text-danger' : ''}">${escapeHtml(lastStatus.message)}</span>${lastStatus.aux !== null && lastStatus.aux !== undefined ? ` <span class="text-muted">Aux heater reading ${Number(lastStatus.aux).toFixed(1)} °C.</span>` : ''}`
    : `<span class="text-muted">On: target ${config.targetC} °C, max heater ${config.maxC} °C. ${connected ? 'Starting…' : 'Waiting for the controller connection.'}</span>`;
}

function escapeHtml(value) { const div = document.createElement('div'); div.textContent = String(value ?? ''); return div.innerHTML; }
