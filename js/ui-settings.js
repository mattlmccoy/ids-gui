/* ===== ui-settings.js — Settings tab (all writable firmware parameters) ===== */

import store from './state.js';
import { send } from './transport.js';
import { flashSentButton } from './utils.js';
import { loadNominalConfig } from './nominal-config.js';
import { isWeirOverflowInverted, setWeirOverflowInverted } from './float-state.js';
import {
  areWeirOverflowNotificationsEnabled,
  setWeirOverflowNotificationsEnabled,
  getRemoteAlertConfig,
  setRemoteAlertConfig,
  sendRemoteTestAlert
} from './notifications.js';
import { enableRemoteControl, disableRemoteControl, getRemoteControlState } from './remote-control.js';
import { redeemPairCode, getMirrorSession, clearMirrorSession } from './mirror-session.js';
import { createPairCode } from './pairing.js';
import { isMirror } from './transport.js';
import { getHeaterVisibility, setHeaterVisibility } from './heater-visibility.js';
import { TEMPERATURE_ROLES, UNUSED_HARDWARE_SUMMARY } from './temperature-roles.js';
import { formatCountdown } from './mode-control.js';
import { syncExperienceControls } from './experience-mode.js';
import { getPressureSensingConfig, setPressureSensingConfig } from './pressure-sensing.js';

/* ---------- Settings Groups ---------- */
const SETTINGS_GROUPS = [
  {
    id: 'network', title: 'Network Configuration', icon: 'bi-ethernet', advanced: true,
    params: [
      { key: 'IP1_SETUP', label: 'IP Octet 1', min: 0, max: 255, step: 1, unit: '' },
      { key: 'IP2_SETUP', label: 'IP Octet 2', min: 0, max: 255, step: 1, unit: '' },
      { key: 'IP3_SETUP', label: 'IP Octet 3', min: 0, max: 255, step: 1, unit: '' },
      { key: 'IP4_SETUP', label: 'IP Octet 4', min: 0, max: 255, step: 1, unit: '' },
    ]
  },
  {
    id: 'temperature', title: 'Temperature Settings', icon: 'bi-thermometer-half',
    params: [
      { key: 'Temperature_SETPOINT', label: 'Fluid Temp target (thermistor after printheads)', min: 0, max: 70, step: 1, unit: '\u00B0C' },
      { key: 'TemperatureMAX_SETPOINT', label: 'Max Heater Temp (aux heater cutoff)', min: 20, max: 100, step: 1, unit: '\u00B0C' },
      { key: 'HeaterTemperature_SETPOINT', label: 'Heater Temp (aux heater target, auto-adjusted by R17 every 15 s)', min: 20, max: 100, step: 1, unit: '\u00B0C' },
    ]
  },
  {
    id: 'pressure', title: 'Pressure / Vacuum', icon: 'bi-speedometer',
    params: [
      { key: 'Vacuum_SETPOINT', label: 'Vacuum Setpoint', min: 0, max: 100, step: 1, unit: '%' },
      { key: 'Flow_SETPOINT', label: 'Recirculation Drive (Flow)', min: 0, max: 100, step: 1, unit: '%' },
      { key: 'PressureMAX_SETPOINT', label: 'Max Pressure', min: 0, max: 100, step: 1, unit: 'psi' },
    ]
  },
  {
    id: 'pumps', title: 'Pump Speeds', icon: 'bi-water', advanced: true,
    params: [
      { key: 'InputPumpSpeed_SETPOINT', label: 'Input Pump', min: 0, max: 100, step: 1, unit: '%' },
      { key: 'FlushPumpSpeed_SETPOINT', label: 'Flush Pump', min: 0, max: 100, step: 1, unit: '%' },
      { key: 'DrainPumpSpeed_SETPOINT', label: 'Drain Pump', min: 0, max: 100, step: 1, unit: '%' },
      { key: 'ServiceRecirculationPumpSpeed_SETPOINT', label: 'Svc Recirc Pump', min: 0, max: 100, step: 1, unit: '%' },
    ]
  },
  {
    id: 'safety', title: 'Safety / Timeouts', icon: 'bi-shield-check', advanced: true,
    params: [
      { key: 'BulkSupplyTimeout_SETPOINT', label: 'Bulk Supply Timeout', min: 0, max: 3600, step: 1, unit: 's' },
    ]
  }
];

const REMOTE_NOTIFICATION_OPTIONS = [
  { key: 'weirOverflow', label: 'Weir overflow', detail: 'Activated and cleared' },
  { key: 'supplyOverflow', label: 'Supply overflow', detail: 'Activated and cleared' },
  { key: 'firmwareAlarm', label: 'Firmware alarms', detail: 'New code and cleared' },
  { key: 'controllerConnection', label: 'USB connection', detail: 'Unexpected disconnect and reconnect' },
  { key: 'staleData', label: 'Stale telemetry', detail: 'Data stopped and recovered' }
];

let populated = false;
const nominalSettings = {};
const settingsHistory = {};

export function initSettingsTab() {
  const panel = document.getElementById('panel-settings');
  panel.innerHTML = buildHTML();
  bindEvents();
  initNominalSettings();
  store.on('data', autoPopulate);
  store.on('float-config', syncWeirOverflowToggle);
  store.on('notification-config', syncNotificationToggle);
  store.on('remote-control', syncRemoteControlStatus);
  store.on('heater-visibility', syncHeaterChannelSettings);
  setInterval(() => syncRemoteControlStatus(), 1000);
  syncExperienceControls();
}

function buildHTML() {
  return `
    <div class="experience-toolbar mb-3">
      <div><span class="experience-eyebrow">Interface</span><strong><span data-experience-current>Simple</span> dashboard</strong><small>Both views use the same controls. Simple reduces visual density; Pro opens the engineering surface.</small></div>
      <div class="experience-actions">
        <div class="experience-segmented" role="group" aria-label="Dashboard complexity">
          <button type="button" data-experience-mode-option="simple" aria-pressed="true"><i class="bi bi-stars me-1"></i>Simple</button>
          <button type="button" data-experience-mode-option="pro" aria-pressed="false"><i class="bi bi-cpu me-1"></i>Pro</button>
        </div>
        <button type="button" class="btn btn-sm btn-outline-secondary" data-experience-reveal data-show-label="Show all settings" data-hide-label="Hide advanced settings"></button>
      </div>
    </div>
    <div class="row g-2">
      ${SETTINGS_GROUPS.map(group => `
        <div class="col-xl-4 col-lg-6 ${group.advanced ? 'experience-advanced' : ''}">
          <div class="dash-card settings-group mb-3">
            <div class="card-header">
              <i class="bi ${group.icon} me-1"></i> ${group.title}
            </div>
            <div class="card-body">
              <div class="sp-grid" style="grid-template-columns:1fr">
                ${group.params.map(p => `
                  <div class="sp-item">
                    <label>${p.label}</label>
                    <input type="number" id="set-${p.key}"
                           min="${p.min}" max="${p.max}" step="${p.step}"
                           placeholder="${p.min}-${p.max}">
                    <button class="btn-sp-send btn-send-setting" data-key="${p.key}">Send</button>
                    <span class="sp-readback" id="setval-${p.key}">--</span>
                    <span class="sp-unit">${p.unit}</span>
                    <div class="sp-meta">
                      <span>Nominal:</span>
                      <button class="value-chip muted" data-kind="nominal" data-key="${p.key}">--</button>
                      <span>Recent:</span>
                      <button class="value-chip muted" data-kind="recent" data-idx="0" data-key="${p.key}">--</button>
                    </div>
                  </div>
                `).join('')}
              </div>
            </div>
          </div>
        </div>
      `).join('')}
    </div>
    <div class="row g-2">
      <div class="col-xl-4 col-lg-6 experience-advanced">
        <div class="dash-card settings-group mb-3">
          <div class="card-header">
            <i class="bi bi-sliders me-1"></i> Weir Float Logic
          </div>
          <div class="card-body">
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <button class="btn-control btn-connect" id="btn-weir-normal">Set Normal (1)</button>
              <button class="btn-control btn-disconnect" id="btn-weir-invert">Set Invert (0)</button>
              <span class="small" style="color:var(--text-muted)">
                Current:
                <span class="font-monospace" id="setval-WeirFloatInvert_SETUP">--</span>
              </span>
            </div>
            <div class="small mt-2" style="color:var(--text-muted)">
              Sends <span class="font-monospace">WeirFloatInvert_SETUP</span> to firmware.
            </div>
          </div>
        </div>
      </div>
      <div class="col-xl-8 col-lg-12 experience-advanced">
        <div class="dash-card settings-group mb-3">
          <div class="card-header d-flex justify-content-between align-items-center">
            <span><i class="bi bi-speedometer2 me-1"></i> Dual Printhead Pressure Sensors</span>
            <span class="badge text-bg-secondary" id="dual-pressure-status">Not configured</span>
          </div>
          <div class="card-body">
            <div class="form-check form-switch mb-3"><input class="form-check-input" type="checkbox" role="switch" id="dual-pressure-enabled"><label class="form-check-label" for="dual-pressure-enabled">Inlet and return sensors installed</label></div>
            <div class="row g-2">
              <div class="col-md-4"><label class="form-label small" for="dual-pressure-inlet-offset">Inlet zero correction (psi)</label><input class="form-control form-control-sm" type="number" id="dual-pressure-inlet-offset" min="-20" max="20" step="0.01"></div>
              <div class="col-md-4"><label class="form-label small" for="dual-pressure-return-offset">Return zero correction (psi)</label><input class="form-control form-control-sm" type="number" id="dual-pressure-return-offset" min="-20" max="20" step="0.01"></div>
              <div class="col-md-4"><label class="form-label small" for="dual-pressure-meniscus-offset">Hydrostatic/nozzle offset (psi)</label><input class="form-control form-control-sm" type="number" id="dual-pressure-meniscus-offset" min="-20" max="20" step="0.01"></div>
            </div>
            <div class="d-flex align-items-center gap-2 mt-3 flex-wrap"><button class="btn-control btn-connect" id="btn-save-dual-pressure"><i class="bi bi-check-lg me-1"></i>Save sensor configuration</button><span class="small text-muted" id="dual-pressure-feedback">Requires firmware telemetry fields <code>InletPressure_STATE</code> and <code>ReturnPressure_STATE</code> in psi.</span></div>
            <div class="small text-muted mt-2">Differential = corrected inlet − corrected return. Estimated meniscus = average of the two corrected ports + hydrostatic/nozzle offset. This estimate assumes the pressure drop through the printhead gallery is approximately linear; validate it against the physical Xaar installation before using limits.</div>
          </div>
        </div>
      </div>
      <div class="col-xl-4 col-lg-6 experience-advanced">
        <div class="dash-card settings-group mb-3">
          <div class="card-header d-flex justify-content-between align-items-center"><span><i class="bi bi-cpu me-1"></i> R17 Firmware Compatibility</span><span class="badge text-bg-warning">Mitigated · not repaired</span></div>
          <div class="card-body">
            <strong class="small">Flush timer cannot be fixed from this web application.</strong>
            <div class="small text-muted mt-2">The compiled R17 timer is not reset when Flush starts, and no source/flash path is available. The GUI therefore sends only one operator-confirmed request, never retries it, excludes it from browser auto-off, requires live readback, and refuses to certify a missing response during commissioning.</div>
            <div class="small text-warning mt-2"><i class="bi bi-exclamation-triangle me-1"></i>Do not interpret a GUI command acknowledgement as verified flushing or fluid flow.</div>
          </div>
        </div>
      </div>
      <div class="col-xl-4 col-lg-6">
        <div class="dash-card settings-group mb-3">
          <div class="card-header">
            <i class="bi bi-arrow-down-up me-1"></i> Weir OVF Display
          </div>
          <div class="card-body">
            <div class="form-check form-switch">
              <input class="form-check-input" type="checkbox" role="switch"
                     id="toggle-weir-ovf-invert">
              <label class="form-check-label" for="toggle-weir-ovf-invert">
                Invert Weir OVF status
              </label>
            </div>
            <div class="small mt-2" style="color:var(--text-muted)">
              Enabled gives the requested convention: float down = OFF, float up = ON.
              This changes display and trends only; the firmware value remains unchanged.
            </div>
          </div>
        </div>
      </div>
      <div class="col-xl-4 col-lg-6">
        <div class="dash-card settings-group mb-3">
          <div class="card-header">
            <i class="bi bi-bell me-1"></i> Local Alerts
          </div>
          <div class="card-body">
            <div class="form-check form-switch">
              <input class="form-check-input" type="checkbox" role="switch"
                     id="toggle-weir-ovf-notifications">
              <label class="form-check-label" for="toggle-weir-ovf-notifications">
                Notify when Weir OVF turns ON
              </label>
            </div>
            <div class="small mt-2" style="color:var(--text-muted)">
              Shows a desktop notification while this app is open and connected.
              Email delivery requires an external notification relay.
            </div>
          </div>
        </div>
      </div>
      <div class="col-xl-4 col-lg-6 experience-advanced">
        <div class="dash-card settings-group mb-3">
          <div class="card-header d-flex justify-content-between align-items-center">
            <span><i class="bi bi-fire me-1"></i> Installed temperature hardware</span>
            <span class="badge text-bg-secondary" id="heater-channel-count">2 installed</span>
          </div>
          <div class="card-body">
            <div class="form-check form-switch mb-2">
              <input class="form-check-input heater-channel-toggle" type="checkbox" role="switch"
                     id="toggle-main-heater-installed" data-heater="MainHeater">
              <label class="form-check-label" for="toggle-main-heater-installed">Main heater installed</label>
              <div class="small text-muted">Large heater system: main relay + main heater thermocouple. Not used on this machine (leave off).</div>
            </div>
            <div class="form-check form-switch">
              <input class="form-check-input heater-channel-toggle" type="checkbox" role="switch"
                     id="toggle-aux-heater-installed" data-heater="AuxHeater">
              <label class="form-check-label" for="toggle-aux-heater-installed">AUX heater installed</label>
              <div class="small text-muted">Small inline heater: aux relay + aux heater sensor. This is what controls the fluid temperature.</div>
            </div>
            <div class="small mt-2"><strong>Fluid temperature sensor:</strong> ${TEMPERATURE_ROLES.FluidTemperature_STATE.purpose} The fluid thermocouple input is not used: keep it empty, because R17 reads a plugged-in fluid thermocouple instead of the thermistor.</div>
            <div class="small text-muted mt-1">${UNUSED_HARDWARE_SUMMARY}</div>
            <div class="alert alert-warning small mt-3 mb-0 py-2">
              Mark an unplugged input as not installed to hide its readbacks and trends. An HTC alert is ignored only when live telemetry identifies that unused input as the source. This does not disable heater power or firmware control.
            </div>
          </div>
        </div>
      </div>
      <div class="col-xl-8 col-lg-12">
        <div class="dash-card settings-group mb-3">
          <div class="card-header d-flex justify-content-between align-items-center">
            <span><i class="bi bi-cloud-arrow-up me-1"></i> Remote Alerts</span>
            <span class="badge text-bg-secondary" id="remote-alert-status">Not configured</span>
          </div>
          <div class="card-body">
            <div class="form-check form-switch mb-3">
              <input class="form-check-input" type="checkbox" role="switch" id="toggle-remote-alerts">
              <label class="form-check-label" for="toggle-remote-alerts">
                Send critical IDS alerts and recoveries
              </label>
            </div>
            <div class="small mb-3" style="color:var(--text-muted)">
              Includes Weir/Supply overflow, firmware alarms, unexpected disconnects, stale telemetry, and read-only mobile status.
              Repeated readings are suppressed; alerts are sent only after the configured debounce.
            </div>
            <div class="remote-pro-config experience-advanced"><div class="d-flex justify-content-between align-items-center mb-2">
              <span class="small fw-semibold">Notification types</span>
              <span class="small" style="color:var(--text-muted)">Changes apply after Save</span>
            </div>
            <div class="remote-notification-grid mb-3">
              ${REMOTE_NOTIFICATION_OPTIONS.map(option => `
                <div class="remote-notification-option">
                  <label class="form-check form-switch mb-0" for="remote-notify-${option.key}">
                    <input class="form-check-input remote-notification-toggle" type="checkbox" role="switch"
                           id="remote-notify-${option.key}" data-notification-key="${option.key}">
                    <span class="form-check-label fw-semibold">${option.label}</span>
                  </label>
                  <span class="remote-notification-detail">${option.detail}</span>
                  <button type="button" class="btn btn-sm btn-outline-primary remote-notification-test"
                          data-alert-test="${option.key}"><i class="bi bi-send me-1"></i>Test fire</button>
                </div>
              `).join('')}
            </div>
            <div class="row g-2">
              <div class="col-lg-7">
                <label class="form-label small mb-1" for="remote-worker-url">Cloudflare Worker URL</label>
                <input class="form-control form-control-sm font-monospace" type="url"
                       id="remote-worker-url" placeholder="https://ids-alert-relay.…workers.dev">
              </div>
              <div class="col-lg-5">
                <label class="form-label small mb-1" for="remote-device-id">Device ID</label>
                <input class="form-control form-control-sm font-monospace" id="remote-device-id"
                       maxlength="80" placeholder="ids-lab-computer">
              </div>
              <div class="col-lg-7">
                <label class="form-label small mb-1" for="remote-device-token">Device token</label>
                <input class="form-control form-control-sm font-monospace" type="password"
                       id="remote-device-token" autocomplete="off" placeholder="Worker DEVICE_TOKEN">
              </div>
              <div class="col-lg-5">
                <label class="form-label small mb-1" for="remote-ntfy-topic">Private ntfy topic (free fallback)</label>
                <input class="form-control form-control-sm font-monospace" type="password"
                       id="remote-ntfy-topic" autocomplete="off" maxlength="64" placeholder="Private topic name">
              </div>
              <div class="col-6 col-lg-2">
                <label class="form-label small mb-1" for="remote-debounce">Debounce (s)</label>
                <input class="form-control form-control-sm" type="number" id="remote-debounce"
                       min="0" max="30" step="1">
              </div>
              <div class="col-6 col-lg-3">
                <label class="form-label small mb-1" for="remote-stale-after">Stale after (s)</label>
                <input class="form-control form-control-sm" type="number" id="remote-stale-after"
                       min="5" max="300" step="1">
              </div>
            </div>
            </div><div class="d-flex align-items-center gap-2 mt-3 flex-wrap">
              <button class="btn-control btn-connect" id="btn-save-remote-alerts">
                <i class="bi bi-check-lg me-1"></i>Save
              </button>
              <button class="btn-control btn-disconnect" id="btn-test-remote-alerts">
                <i class="bi bi-send me-1"></i>Send test alert
              </button>
              <span class="small" id="remote-alert-feedback" style="color:var(--text-muted)">
                Credentials and the private ntfy topic stay in this browser and are not included in GitHub Pages.
              </span>
            </div>
            <div class="alert alert-warning mt-3 mb-0">
              <div class="fw-semibold"><i class="bi bi-shield-lock me-1"></i>Remote control safety latch</div>
              <div class="small my-2">Remote commands are ignored unless an operator at this computer enables a temporary 30-minute window. Cloud Stop is not an emergency stop and must not replace local safety controls.</div>
              <div class="d-flex gap-2 align-items-center flex-wrap">
                <button class="btn btn-sm btn-warning" id="btn-enable-remote-control">Enable for 30 minutes</button>
                <button class="btn btn-sm btn-outline-secondary" id="btn-disable-remote-control">Disable now</button>
                <span class="badge text-bg-secondary" id="remote-control-status">Disabled</span>
              </div>
            </div>
            <div class="alert alert-info mt-3 mb-0">
              <div class="fw-semibold"><i class="bi bi-link-45deg me-1"></i>Mirror control to a laptop</div>
              <div class="small my-2">Pair a laptop to view and control this machine remotely — it loads the same app over the cloud relay. <strong>Pairing arms the 30-minute remote-control window automatically</strong>, so the paired laptop can drive the machine right away; it only needs the USB controller connected here. The same buttons are on the Operation tab.</div>
              <div class="d-flex gap-2 align-items-center flex-wrap">
                <button class="btn btn-sm btn-info" id="btn-pair-laptop">Pair a laptop</button>
                <span id="pair-code-output" class="small" style="color:var(--text-muted)"></span>
              </div>
              <hr class="my-2">
              <div class="small mb-2">On the <strong>laptop</strong>: enter the 4-digit code shown on the connected desktop.</div>
              <div class="d-flex gap-2 align-items-center flex-wrap">
                <input class="form-control form-control-sm font-monospace" id="mirror-pair-code" inputmode="numeric" maxlength="4" style="max-width:6rem" placeholder="0000">
                <button class="btn btn-sm btn-outline-info" id="btn-mirror-connect">Connect remotely</button>
                <button class="btn btn-sm btn-outline-secondary d-none" id="btn-mirror-leave">Leave remote session</button>
                <span class="small" id="mirror-connect-status" style="color:var(--text-muted)"></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div class="small mt-1" style="color:var(--text-muted)">
      <i class="bi bi-info-circle me-1"></i>
      Values are sent to the firmware immediately. Current firmware values shown on the right.
    </div>
  `;
}

function bindEvents() {
  syncWeirOverflowToggle();
  syncNotificationToggle();
  syncRemoteAlertForm();
  syncRemoteControlStatus(getRemoteControlState());
  syncHeaterChannelSettings();
  syncPressureSensingSettings();
  document.getElementById('toggle-weir-ovf-invert')?.addEventListener('change', e => {
    setWeirOverflowInverted(e.target.checked);
  });
  document.getElementById('toggle-weir-ovf-notifications')?.addEventListener('change', async e => {
    e.target.disabled = true;
    const enabled = await setWeirOverflowNotificationsEnabled(e.target.checked);
    e.target.checked = enabled;
    e.target.disabled = false;
  });
  document.querySelectorAll('.heater-channel-toggle').forEach(toggle => {
    toggle.addEventListener('change', event => {
      const heaterName = event.currentTarget.dataset.heater;
      setHeaterVisibility(heaterName, event.currentTarget.checked);
      syncHeaterChannelSettings();
      store.log('info', `${heaterName === 'AuxHeater' ? 'AUX' : 'Main'} heater marked ${event.currentTarget.checked ? 'installed' : 'not installed'} in this browser`);
    });
  });
  document.getElementById('btn-weir-normal')?.addEventListener('click', () => {
    send('{"WeirFloatInvert_SETUP":"1"}');
    store.log('command', 'WeirFloatInvert_SETUP = 1');
  });
  document.getElementById('btn-weir-invert')?.addEventListener('click', () => {
    send('{"WeirFloatInvert_SETUP":"0"}');
    store.log('command', 'WeirFloatInvert_SETUP = 0');
  });
  document.getElementById('btn-save-remote-alerts')?.addEventListener('click', () => {
    const config = saveRemoteAlertForm();
    setRemoteFeedback(config.enabled ? 'Remote alerts enabled.' : 'Remote alert settings saved (disabled).', 'success');
  });
  document.getElementById('btn-test-remote-alerts')?.addEventListener('click', async e => {
    await testRemoteAlert(e.currentTarget, null, 'General');
  });
  document.querySelectorAll('[data-alert-test]').forEach(button => {
    button.addEventListener('click', async event => {
      const key = event.currentTarget.dataset.alertTest;
      const label = REMOTE_NOTIFICATION_OPTIONS.find(option => option.key === key)?.label || key;
      await testRemoteAlert(event.currentTarget, key, label);
    });
  });
  document.getElementById('btn-enable-remote-control')?.addEventListener('click', () => {
    try {
      const status = enableRemoteControl();
      syncRemoteControlStatus(status);
    } catch (error) {
      setRemoteFeedback(error.message, 'danger');
    }
  });
  document.getElementById('btn-disable-remote-control')?.addEventListener('click', () => {
    syncRemoteControlStatus(disableRemoteControl('Disabled by local operator'));
  });
  document.getElementById('btn-pair-laptop')?.addEventListener('click', async () => {
    const out = document.getElementById('pair-code-output');
    out.textContent = 'Requesting code…';
    try {
      const { code, controlArmed, controlError } = await createPairCode();
      out.innerHTML = `Code: <span class="fs-4 font-monospace fw-bold">${code}</span> · expires in 5 min` +
        (controlArmed
          ? ' · <span class="text-success">remote control armed for 30 minutes</span>'
          : ` · <span class="text-warning">control not armed: ${controlError}</span>`);
    } catch (error) { out.textContent = `Could not create code: ${error.message}`; }
  });
  document.getElementById('btn-mirror-connect')?.addEventListener('click', async () => {
    const code = document.getElementById('mirror-pair-code')?.value.trim();
    const status = document.getElementById('mirror-connect-status');
    if (!/^\d{4}$/.test(code)) { status.textContent = 'Enter the 4-digit code shown on the desktop.'; return; }
    status.textContent = 'Pairing…';
    try {
      await redeemPairCode(code);
      status.textContent = 'Paired. Loading mirror…';
      location.reload();
    } catch (error) { status.textContent = error.message; }
  });
  document.getElementById('btn-mirror-leave')?.addEventListener('click', () => {
    clearMirrorSession();
    location.reload();
  });
  syncMirrorUI();
  document.getElementById('btn-save-dual-pressure')?.addEventListener('click', () => {
    const config = setPressureSensingConfig({
      enabled: document.getElementById('dual-pressure-enabled')?.checked,
      inletOffsetPsi: document.getElementById('dual-pressure-inlet-offset')?.value,
      returnOffsetPsi: document.getElementById('dual-pressure-return-offset')?.value,
      meniscusOffsetPsi: document.getElementById('dual-pressure-meniscus-offset')?.value
    });
    syncPressureSensingSettings(config);
    const feedback = document.getElementById('dual-pressure-feedback');
    if (feedback) feedback.textContent = config.enabled ? 'Sensor pipeline enabled; waiting for both firmware telemetry fields.' : 'Sensor pipeline disabled.';
  });

  document.querySelectorAll('.btn-send-setting').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      const input = document.getElementById(`set-${key}`);
      const val = input.value.trim();
      if (val === '') return;
      if (!input.checkValidity()) {
        input.reportValidity();
        store.log('warning', `Rejected out-of-range value for ${key}: ${val}`);
        return;
      }
      pushHistory(settingsHistory, key, val);
      refreshSettingChips(key);
      send(`{"${key}":"${val}"}`);
      flashSentButton(btn, 'Send');
      store.log('command', `Setting ${key} = ${val}`);
    });
  });

  document.querySelectorAll('.value-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const key = chip.dataset.key;
      const kind = chip.dataset.kind;
      const idx = chip.dataset.idx ? parseInt(chip.dataset.idx, 10) : null;
      let val = null;
      if (kind === 'nominal') val = nominalSettings[key];
      if (kind === 'recent' && idx !== null) val = (settingsHistory[key] || [])[idx];
      if (val === undefined || val === null || val === '--') return;
      const input = document.getElementById(`set-${key}`);
      if (input) input.value = val;
    });
  });

}

function syncPressureSensingSettings(config = getPressureSensingConfig()) {
  const fields = {
    'dual-pressure-enabled': config.enabled,
    'dual-pressure-inlet-offset': config.inletOffsetPsi,
    'dual-pressure-return-offset': config.returnOffsetPsi,
    'dual-pressure-meniscus-offset': config.meniscusOffsetPsi
  };
  for (const [id, value] of Object.entries(fields)) {
    const element = document.getElementById(id);
    if (!element) continue;
    if (element.type === 'checkbox') element.checked = !!value;
    else element.value = value;
  }
  const status = document.getElementById('dual-pressure-status');
  if (status) {
    status.textContent = config.enabled ? 'Enabled · awaiting telemetry' : 'Not configured';
    status.className = `badge ${config.enabled ? 'text-bg-warning' : 'text-bg-secondary'}`;
  }
}

async function testRemoteAlert(button, notificationKey, label) {
  button.disabled = true;
  setRemoteFeedback(`Test firing ${label}…`);
  try {
    const result = await sendRemoteTestAlert(readRemoteAlertForm(), notificationKey);
    const delivery = result.event?.notification_status || 'accepted';
    const channels = result.deliveries ? ` ntfy: ${result.deliveries.ntfy}; Slack: ${result.deliveries.slack}.` : '';
    const relayError = result.event?.notification_error ? ` Relay error: ${result.event.notification_error}.` : '';
    const fallback = result.directFallback ? ' Browser fallback delivered directly to ntfy.' : '';
    setRemoteFeedback(`${label} test ${delivery}.${channels}${relayError}${fallback}`, delivery === 'failed' ? 'danger' : 'success');
  } catch (error) {
    setRemoteFeedback(`${label} test failed: ${error.message}`, 'danger');
  } finally {
    button.disabled = false;
  }
}

function syncWeirOverflowToggle() {
  const toggle = document.getElementById('toggle-weir-ovf-invert');
  if (toggle) toggle.checked = isWeirOverflowInverted();
}

function syncNotificationToggle() {
  const toggle = document.getElementById('toggle-weir-ovf-notifications');
  if (toggle) toggle.checked = areWeirOverflowNotificationsEnabled();
}

function syncHeaterChannelSettings() {
  const visibility = getHeaterVisibility();
  const fields = {
    'toggle-main-heater-installed': visibility.MainHeater,
    'toggle-aux-heater-installed': visibility.AuxHeater
  };
  for (const [id, installed] of Object.entries(fields)) {
    const toggle = document.getElementById(id);
    if (toggle) toggle.checked = !!installed;
  }
  const installedCount = Object.values(visibility).filter(Boolean).length;
  const badge = document.getElementById('heater-channel-count');
  if (badge) {
    badge.textContent = `${installedCount} installed`;
    badge.className = `badge ${installedCount ? 'text-bg-secondary' : 'text-bg-warning'}`;
  }
}

function syncRemoteAlertForm() {
  const config = getRemoteAlertConfig();
  const fields = {
    'toggle-remote-alerts': config.enabled,
    'remote-worker-url': config.workerUrl,
    'remote-device-token': config.deviceToken,
    'remote-ntfy-topic': config.ntfyTopic,
    'remote-device-id': config.deviceId,
    'remote-debounce': config.debounceSeconds,
    'remote-stale-after': config.staleAfterSeconds
  };
  for (const [id, value] of Object.entries(fields)) {
    const element = document.getElementById(id);
    if (!element) continue;
    if (element.type === 'checkbox') element.checked = !!value;
    else element.value = value;
  }
  for (const option of REMOTE_NOTIFICATION_OPTIONS) {
    const toggle = document.getElementById(`remote-notify-${option.key}`);
    if (toggle) toggle.checked = config.notifications?.[option.key] !== false;
  }
  updateRemoteStatus(config);
}

function readRemoteAlertForm() {
  return {
    enabled: document.getElementById('toggle-remote-alerts')?.checked,
    workerUrl: document.getElementById('remote-worker-url')?.value,
    deviceToken: document.getElementById('remote-device-token')?.value,
    ntfyTopic: document.getElementById('remote-ntfy-topic')?.value,
    deviceId: document.getElementById('remote-device-id')?.value,
    debounceSeconds: document.getElementById('remote-debounce')?.value,
    staleAfterSeconds: document.getElementById('remote-stale-after')?.value,
    notifications: Object.fromEntries(REMOTE_NOTIFICATION_OPTIONS.map(option => [
      option.key,
      document.getElementById(`remote-notify-${option.key}`)?.checked !== false
    ]))
  };
}

function saveRemoteAlertForm() {
  const config = setRemoteAlertConfig(readRemoteAlertForm());
  syncRemoteAlertForm();
  return config;
}

function updateRemoteStatus(config) {
  const status = document.getElementById('remote-alert-status');
  if (!status) return;
  const configured = !!(config.workerUrl && config.deviceToken && config.deviceId);
  const selected = Object.values(config.notifications || {}).filter(Boolean).length;
  status.textContent = config.enabled && configured ? `Enabled · ${selected}/${REMOTE_NOTIFICATION_OPTIONS.length}` : configured ? 'Configured' : 'Not configured';
  status.className = `badge ${config.enabled && configured ? 'text-bg-success' : configured ? 'text-bg-warning' : 'text-bg-secondary'}`;
}

function setRemoteFeedback(message, kind = '') {
  const element = document.getElementById('remote-alert-feedback');
  if (!element) return;
  element.textContent = message;
  element.style.color = kind === 'success' ? 'var(--accent-green)' : kind === 'danger' ? 'var(--accent-red)' : 'var(--text-muted)';
}

function syncRemoteControlStatus(status = getRemoteControlState()) {
  const element = document.getElementById('remote-control-status');
  if (!element) return;
  element.innerHTML = status.active ? `<i class="bi bi-clock me-1"></i>${formatCountdown(status.enabledUntil - Date.now())} remaining` : 'Disabled';
  element.className = `badge ${status.active ? 'text-bg-warning' : 'text-bg-secondary'}`;
}

function syncMirrorUI() {
  const mirror = isMirror() ? getMirrorSession() : null;
  document.getElementById('btn-mirror-leave')?.classList.toggle('d-none', !mirror);
  if (!mirror) return;
  // Paired mirror device: the pairing setup controls are inert here; show status + banner.
  const pairBtn = document.getElementById('btn-pair-laptop');
  const connectBtn = document.getElementById('btn-mirror-connect');
  const codeInput = document.getElementById('mirror-pair-code');
  if (pairBtn) pairBtn.disabled = true;
  if (connectBtn) connectBtn.disabled = true;
  if (codeInput) codeInput.disabled = true;
  const status = document.getElementById('mirror-connect-status');
  if (status) status.textContent = `Mirroring ${mirror.deviceId}`;
  mountMirrorBanner(mirror.deviceId);
}

function mountMirrorBanner(deviceId) {
  if (document.getElementById('mirror-banner')) return;
  const banner = document.createElement('div');
  banner.id = 'mirror-banner';
  banner.textContent = `🔗 Mirroring ${deviceId} — remote`;
  banner.style.cssText = 'position:fixed;bottom:10px;right:10px;z-index:1080;background:#0369a1;color:#fff;padding:.35rem .7rem;border-radius:.5rem;font-size:.8rem;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.4)';
  document.body.appendChild(banner);
}

function autoPopulate(data) {
  const weirRead = document.getElementById('setval-WeirFloatInvert_SETUP');
  if (weirRead && data.WeirFloatInvert_SETUP !== undefined) {
    weirRead.textContent = data.WeirFloatInvert_SETUP;
  }

  for (const group of SETTINGS_GROUPS) {
    for (const p of group.params) {
      const readEl = document.getElementById(`setval-${p.key}`);
      if (readEl && data[p.key] !== undefined) {
        readEl.textContent = data[p.key];
      }
    }
  }

  if (populated) return;
  let any = false;
  for (const group of SETTINGS_GROUPS) {
    for (const p of group.params) {
      if (data[p.key] !== undefined) {
        const input = document.getElementById(`set-${p.key}`);
        if (input && !input.value) { input.value = data[p.key]; any = true; }
      }
    }
  }
  if (any) populated = true;
}

function pushHistory(map, key, val) {
  if (!map[key]) map[key] = [];
  const list = map[key];
  list.unshift(val);
  if (list.length > 1) list.length = 1;
}

function refreshSettingChips(key) {
  const nom = nominalSettings[key];
  const recent = settingsHistory[key] || [];
  document.querySelectorAll(`.value-chip[data-key="${key}"][data-kind="nominal"]`).forEach(el => {
    el.textContent = nom !== undefined ? nom : '--';
    el.classList.toggle('muted', nom === undefined);
  });
  document.querySelectorAll(`.value-chip[data-key="${key}"][data-kind="recent"][data-idx="0"]`).forEach(el => {
    const v = recent[0];
    el.textContent = v !== undefined ? v : '--';
    el.classList.toggle('muted', v === undefined);
  });
}

async function initNominalSettings() {
  const nominal = await loadNominalConfig();
  if (!nominal?.settings) return;
  for (const group of SETTINGS_GROUPS) {
    for (const p of group.params) {
      const val = nominal.settings[p.key];
      if (val === undefined) continue;
      nominalSettings[p.key] = val;
      refreshSettingChips(p.key);
    }
  }
}
