/* ===== ui-run-view.js — Run mode: live vacuum + weir trends beside the Operation controls =====
   Shows only what operators watch while printing: vacuum against its setpoint, and the weir float,
   weir overflow float and input pump history. Reads the same sample buffer the Trends tab keeps
   (getChartData), so nothing is stored twice. Visible only in Run mode (see experience-mode.js). */

import store from './state.js';
import { getChartData } from './ui-charts.js';
import { getFloatDisplayState } from './float-state.js';

const WINDOW_KEY = 'ids.runView.windowMinutes';
const WINDOW_OPTIONS = [5, 15, 30, 60];
const LANES = [
  { key: 'WeirFloat_STATE', label: 'Weir', color: '#34d399', float: true },
  { key: 'WeirOverflowFloat_STATE', label: 'Weir OVF', color: '#a78bfa', float: true },
  { key: 'InputPump_STATE', label: 'Input pump', color: '#f59e0b', float: false }
];
const GRID = 'rgba(42,46,58,0.6)';
const TICK = '#8b8fa3';

let root = null;
let vacuumChart = null;
let lanesChart = null;
let dirty = true;
let windowMinutes = readWindow();

export function initRunView(container) {
  root = container;
  if (!root) return;
  root.innerHTML = `<div class="dash-card accent-blue mb-3">
    <div class="card-header d-flex justify-content-between align-items-center">
      <span><i class="bi bi-graph-up me-1"></i> Live trends</span>
      <select class="form-select form-select-sm" id="run-view-window" style="width:auto" aria-label="Trend time window">
        ${WINDOW_OPTIONS.map(m => `<option value="${m}" ${m === windowMinutes ? 'selected' : ''}>Last ${m} min</option>`).join('')}
      </select>
    </div>
    <div class="card-body py-2">
      <div class="small text-muted mb-1">Vacuum and vacuum setpoint</div>
      <div class="run-chart"><canvas id="run-chart-vacuum"></canvas></div>
      <div class="small text-muted mt-2 mb-1">Weir, Weir OVF and input pump</div>
      <div class="run-chart run-chart-states"><canvas id="run-chart-lanes"></canvas></div>
    </div>
  </div>`;
  root.querySelector('#run-view-window').addEventListener('change', event => {
    windowMinutes = Number(event.target.value);
    try { localStorage.setItem(WINDOW_KEY, String(windowMinutes)); } catch (_) { /* non-persistent browser */ }
    refresh();
  });
  store.on('data', () => { dirty = true; });
  window.addEventListener('ids-experience-mode', () => setTimeout(refresh, 50));
  // Redraw at most once a second, and only while Run mode is on screen.
  setInterval(() => { if (dirty && root.offsetParent) refresh(); }, 1000);
}

function refresh() {
  if (!root?.offsetParent) return;
  dirty = false;
  ensureCharts();
  const now = Date.now();
  const cutoff = now - windowMinutes * 60_000;
  const points = getChartData().filter(p => p.timestamp >= cutoff);
  vacuumChart.data.datasets[0].data = points.filter(p => Number.isFinite(p.Vacuum_STATE)).map(p => ({ x: p.timestamp, y: p.Vacuum_STATE }));
  vacuumChart.data.datasets[1].data = points.filter(p => Number.isFinite(p.Vacuum_SETPOINT)).map(p => ({ x: p.timestamp, y: p.Vacuum_SETPOINT }));
  LANES.forEach((lane, index) => {
    lanesChart.data.datasets[index].data = points
      .filter(p => p[lane.key] !== undefined)
      .map(p => ({ x: p.timestamp, y: index * 2 + laneState(lane, p[lane.key]) }))
      .filter(p => Number.isFinite(p.y));
  });
  for (const chart of [vacuumChart, lanesChart]) {
    chart.options.scales.x.min = cutoff;
    chart.options.scales.x.max = now;
    chart.update('none');
  }
}

function laneState(lane, raw) {
  if (lane.float) return getFloatDisplayState(lane.key, raw) ?? NaN;
  const n = Number(raw);
  return n === 1 ? 1 : n === 0 ? 0 : NaN;
}

function ensureCharts() {
  if (vacuumChart) return;
  const time = {
    type: 'time',
    time: { tooltipFormat: 'HH:mm:ss', displayFormats: { second: 'HH:mm:ss', minute: 'HH:mm' } },
    grid: { color: GRID },
    ticks: { color: TICK, font: { size: 10 }, maxTicksLimit: 6 }
  };
  const legend = { position: 'top', align: 'end', labels: { boxWidth: 10, color: TICK, font: { size: 10 } } };
  vacuumChart = new Chart(document.getElementById('run-chart-vacuum'), {
    type: 'line',
    data: {
      datasets: [
        { label: 'Vacuum (cmH\u2082O)', data: [], borderColor: '#4c8dff', backgroundColor: '#4c8dff', borderWidth: 2, pointRadius: 0, yAxisID: 'yVacuum' },
        { label: 'Vac setpoint (% raw)', data: [], borderColor: '#34d399', backgroundColor: '#34d399', borderWidth: 2, borderDash: [5, 5], pointRadius: 0, stepped: true, yAxisID: 'ySetpoint' }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: time,
        yVacuum: { position: 'left', grid: { color: GRID }, ticks: { color: TICK, font: { size: 10 } }, title: { display: true, text: 'cmH\u2082O', color: TICK } },
        ySetpoint: { position: 'right', grid: { drawOnChartArea: false }, ticks: { color: TICK, font: { size: 10 } }, title: { display: true, text: 'SP %', color: TICK } }
      },
      plugins: { legend }
    }
  });
  lanesChart = new Chart(document.getElementById('run-chart-lanes'), {
    type: 'line',
    data: {
      datasets: LANES.map(lane => ({ label: lane.label, data: [], borderColor: lane.color, backgroundColor: lane.color, borderWidth: 2, pointRadius: 0, stepped: true, spanGaps: true }))
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: time,
        y: {
          min: -0.35, max: LANES.length * 2 - 0.65, grid: { color: GRID },
          afterBuildTicks: axis => { axis.ticks = Array.from({ length: LANES.length * 2 }, (_, value) => ({ value })); },
          ticks: {
            color: TICK, font: { size: 9 },
            callback: value => {
              const lane = LANES[Math.floor(Number(value) / 2)];
              if (!lane) return '';
              const on = Number(value) % 2 === 1;
              return `${lane.label} ${lane.float ? (on ? 'UP' : 'DOWN') : (on ? 'ON' : 'OFF')}`;
            }
          }
        }
      },
      plugins: { legend: { display: false } }
    }
  });
}

function readWindow() {
  try {
    const stored = Number(localStorage.getItem(WINDOW_KEY));
    return WINDOW_OPTIONS.includes(stored) ? stored : 15;
  } catch (_) { return 15; }
}
