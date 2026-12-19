/* ===== app.js — Entry point: wires serial, state, and UI modules ===== */

import store from './state.js';
import { isSerialSupported, autoConnectOnLoad } from './serial.js';
import { setActiveTransport, getActiveTransport } from './transport.js';
import { createCloudTransport } from './cloud-transport.js';
import { getMirrorSession } from './mirror-session.js';
import { setFloatMirrorPassthrough } from './float-state.js';
import { decodeAlarmStatus, isActiveError } from './errors.js';
import { shouldSuppressHeaterError } from './heater-visibility.js';
import { initDialogs } from './ui-dialogs.js';
import { initOperationTab } from './ui-operation.js';
import { initMonitorTab } from './ui-monitor.js';
import { initSettingsTab } from './ui-settings.js';
import { initChartsTab } from './ui-charts.js';
import { initLogTab } from './ui-log.js';
import { initInkTab } from './ui-ink.js';
import { initValidationTab } from './ui-validation.js';
import { initDebugTab } from './ui-debug.js';
import { initCSVExport, exportSessionCSV } from './csv-export.js';
import { initNotifications } from './notifications.js';
import { initRemoteControl } from './remote-control.js';
import { initDiagnostics } from './diagnostics.js';
import { initExperienceMode } from './experience-mode.js';
import { initChangelog } from './ui-changelog.js';
import { initComponentRuntimeTracking } from './component-runtime.js';
import { initIncidentLog } from './incident-log.js';
import { drainBody } from './utils.js';

const CURRENT_WEB_BUILD = document.querySelector('meta[name="ids-build-commit"]')?.content || 'local';
const UPDATE_CHECK_INTERVAL_MS = 60_000;

/* ---------- Boot ---------- */

function boot() {
  initThemeToggle();
  initExperienceMode();
  initChangelog();
  initSerialPicker();
  initDeploymentUpdates();
  initPWA();

  // Select transport: a paired mirror session runs over the cloud relay; otherwise Web Serial.
  const mirrorSession = getMirrorSession();
  initIncidentLog({ mode: mirrorSession ? 'mirror' : 'serial' });
  if (mirrorSession) {
    setActiveTransport(createCloudTransport(mirrorSession));
    setFloatMirrorPassthrough(true); // host relays display-normalized floats; don't invert twice
  } else if (!isSerialSupported()) {
    document.querySelector('.container-fluid.mt-2').innerHTML = `
      <div class="alert alert-danger mt-4" role="alert">
        <h4 class="alert-heading"><i class="bi bi-exclamation-triangle-fill me-2"></i>Web Serial Not Supported</h4>
        <p class="mb-0">This browser does not support the Web Serial API. Use
        <strong>Chrome</strong> or <strong>Edge</strong> 89+, or pair this laptop to a connected desktop.</p>
      </div>
    `;
    return;
  }

  // Initialize modules
  initDiagnostics();
  initComponentRuntimeTracking();
  initDialogs();
  initOperationTab();
  initMonitorTab();
  initSettingsTab();
  initChartsTab();
  initLogTab();
  initDebugTab();
  initInkTab();
  initValidationTab();
  initCSVExport();
  initNotifications();
  initRemoteControl();
  // R17 stops Run after 45 s without GUI messages: reconnect at once after a reload or update.
  if (!mirrorSession) void autoConnectOnLoad();

  // Wire up connection badge
  store.on('connection', updateConnectionBadge);
  store.on('simulation', updateSimulationBadge);

  // In mirror mode, start streaming telemetry from the relay immediately.
  if (mirrorSession) getActiveTransport().connect();

  // Wire up navbar badges (SystemID, SoftwareRev)
  store.on('data', updateNavbarBadges);

  // Wire up page title from SystemID
  store.on('data', updatePageTitle);

  // Wire up alarm banner dismiss button
  document.getElementById('alarm-banner-dismiss').addEventListener('click', () => {
    document.getElementById('alarm-banner').classList.add('d-none');
  });

  // Log error transitions to Event Log
  store.on('error', logErrorEvent);

  // Add CSV export button to trending tab toolbar
  addCSVExportButton();

  store.log('info', 'IDS GUI R18 initialized');
}

function updateSimulationBadge(state) {
  const badge = document.getElementById('simulation-badge');
  if (!badge) return;
  badge.classList.toggle('d-none', !state?.active);
  badge.innerHTML = state?.active ? `<i class="bi bi-bezier2 me-1"></i>SIMULATION · ${String(state.scenario || '').toUpperCase()}` : '';
  document.body.classList.toggle('simulation-active', !!state?.active);
}

function initDeploymentUpdates() {
  void checkDeploymentInfo();
  const timer = setInterval(checkDeploymentInfo, UPDATE_CHECK_INTERVAL_MS);
  window.addEventListener('beforeunload', () => clearInterval(timer), { once: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkDeploymentInfo();
  });
  document.getElementById('btn-apply-web-update')?.addEventListener('click', () => {
    location.assign(`./update.html?from=${encodeURIComponent(CURRENT_WEB_BUILD)}`);
  });
}

async function checkDeploymentInfo() {
  try {
    const response = await fetch(`./build-info.json?check=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) { await drainBody(response); return; }
    const info = await response.json();
    if (info.channel !== 'github-pages' || !info.commit) return;
    const badge = document.getElementById('deployment-badge');
    if (!badge) return;
    const running = CURRENT_WEB_BUILD === 'local' ? info.commit : CURRENT_WEB_BUILD;
    const updateAvailable = CURRENT_WEB_BUILD !== 'local' && info.commit !== CURRENT_WEB_BUILD;
    badge.textContent = `WEB ${String(running).slice(0, 7)}${updateAvailable ? ' • UPDATE' : ''}`;
    badge.title = updateAvailable
      ? `Running ${CURRENT_WEB_BUILD}\nAvailable ${info.commit}\nDeployed ${info.builtAt || ''}`
      : `GitHub Pages build ${running}\nDeployed ${info.builtAt || ''}`;
    badge.className = `badge ${updateAvailable ? 'text-bg-warning' : 'bg-secondary'}`;
    badge.classList.remove('d-none');
    document.getElementById('update-banner')?.classList.toggle('d-none', !updateAvailable);
  } catch (_) {
    // Electron and ad-hoc local servers do not include build-info.json.
  }
}

function initPWA() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./service-worker.js').then(registration => registration.update()).catch(error => {
      console.warn('[pwa] Service worker registration failed:', error);
    });
  }
  let installPrompt = null;
  const button = document.getElementById('install-app');
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    button?.classList.remove('d-none');
  });
  button?.addEventListener('click', async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    button.classList.add('d-none');
  });
  window.addEventListener('appinstalled', () => button?.classList.add('d-none'));
}

// Boot immediately if DOM is already ready (module loaded after DOMContentLoaded)
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

function initThemeToggle() {
  const btn = document.getElementById('theme-toggle');
  const icon = document.getElementById('theme-toggle-icon');
  if (!btn || !icon) return;

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-bs-theme', theme);
    icon.className = theme === 'dark' ? 'bi bi-moon-stars-fill' : 'bi bi-sun-fill';
  }

  const stored = localStorage.getItem('ids-theme');
  const initial = stored || document.documentElement.getAttribute('data-bs-theme') || 'dark';
  applyTheme(initial);

  btn.addEventListener('click', () => {
    const current = document.documentElement.getAttribute('data-bs-theme') || 'dark';
    const next = current === 'dark' ? 'light' : 'dark';
    localStorage.setItem('ids-theme', next);
    applyTheme(next);
  });
}

function initSerialPicker() {
  if (!window.serialPicker) return;
  const modalEl = document.getElementById('serial-modal');
  const listEl = document.getElementById('serial-port-list');
  const cancelBtn = document.getElementById('serial-modal-cancel');
  if (!modalEl || !listEl) return;
  const modal = new bootstrap.Modal(modalEl);

  function renderList(ports) {
    listEl.innerHTML = '';
    ports.forEach(p => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'list-group-item list-group-item-action';
      const vid = p.vendorId ? `VID:${p.vendorId}` : 'VID:—';
      const pid = p.productId ? `PID:${p.productId}` : 'PID:—';
      const name = p.displayName || p.path || 'Serial Device';
      btn.innerHTML = `<div class="d-flex justify-content-between align-items-center">
        <span>${name}</span>
        <span class="text-muted small">${vid} ${pid}</span>
      </div>`;
      btn.addEventListener('click', () => {
        window.serialPicker.selectPort(p.portId);
        modal.hide();
      });
      listEl.appendChild(btn);
    });
    modal.show();
  }

  window.serialPicker.onPortList(renderList);
  cancelBtn?.addEventListener('click', () => window.serialPicker.cancel());
}

/* ---------- Connection Badge ---------- */

function updateConnectionBadge(state) {
  const badge = document.getElementById('connection-badge');
  const text = document.getElementById('connection-status-text');

  const stateMap = {
    DISCONNECTED: { class: 'disconnected', text: 'Disconnected' },
    CONNECTING:   { class: 'connecting',   text: 'Connecting...' },
    RECONNECTING: { class: 'connecting',   text: 'Reconnecting…' },
    CONNECTED:    { class: 'connected',    text: 'Connected' },
    ERROR:        { class: 'error',        text: 'Error' }
  };

  const cfg = stateMap[state] || stateMap.DISCONNECTED;
  badge.className = `connection-badge ${cfg.class}`;
  text.textContent = cfg.text;
}

/* ---------- Navbar Badges ---------- */

function updateNavbarBadges(data) {
  if (data.SystemID) {
    const el = document.getElementById('system-id-badge');
    el.textContent = data.SystemID;
    el.classList.remove('d-none');
  }
  if (data.SoftwareRev) {
    const el = document.getElementById('sw-rev-badge');
    el.textContent = `FW ${data.SoftwareRev}`;
    el.classList.remove('d-none');
  }
}

/* ---------- Page Title ---------- */

let titleSet = false;
let lastLoggedErrorCode = null;

function updatePageTitle(data) {
  if (!titleSet && data.SystemID) {
    document.title = `${data.SystemID} — APS IDS R18`;
    titleSet = true;
  }
}

function logErrorEvent(payload) {
  const { error } = decodeAlarmStatus(payload.raw);
  if (isActiveError(error.code) && !shouldSuppressHeaterError(error.code, payload.raw)) {
    if (error.code === lastLoggedErrorCode) return;
    lastLoggedErrorCode = error.code;
    const sev = error.severity === 'warning' ? 'warning' : (error.severity === 'info' ? 'info' : 'error');
    const msg = `${error.code} — ${error.title}. ${error.detail}`;
    store.log(sev, msg);
  } else if (lastLoggedErrorCode) {
    store.log('info', `Error cleared (${lastLoggedErrorCode})`);
    lastLoggedErrorCode = null;
  }
}

/* ---------- CSV Export Button ---------- */

function addCSVExportButton() {
  // Observe when trending tab becomes visible and add export button
  const trendingToolbar = document.querySelector('#panel-trending .d-flex');
  if (trendingToolbar) {
    const exportBtn = document.createElement('button');
    exportBtn.className = 'btn btn-sm btn-outline-secondary';
    exportBtn.innerHTML = '<i class="bi bi-download me-1"></i>Export Data CSV';
    exportBtn.addEventListener('click', exportSessionCSV);

    // Insert before the point count span
    const countSpan = document.getElementById('chart-point-count');
    if (countSpan) {
      trendingToolbar.insertBefore(exportBtn, countSpan);
    } else {
      trendingToolbar.appendChild(exportBtn);
    }
  }
}
