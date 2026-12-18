/* ===== ui-run-view.js — Run mode: live vacuum + weir trends beside the Operation controls =====
   Shows only what operators watch while printing: vacuum against its setpoint, and the weir float,
   weir overflow float and input pump history. Reads the same sample buffer the Trends tab keeps
   (getChartData), so nothing is stored twice. Visible only in Run mode (see experience-mode.js). */

import store from './state.js';
import { getChartData } from './ui-charts.js';
import { getFloatDisplayState } from './float-state.js';

const WINDOW_KEY = 'ids.runView.windowMinutes';
const WINDOW_OPTIONS = [5, 15, 30, 60];
const SMOOTH_MS = 10_000; // rolling mean so the 1 Hz vacuum ripple doesn't hide the trend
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
      <div class="d-flex justify-content-between small mb-1"><span class="text-muted">Vacuum (10 s average, raw faint) and vacuum setpoint</span><span id="run-vac-now"></span></div>
      <div class="run-chart"><canvas id="run-chart-vacuum"></canvas></div>
      <div class="d-flex justify-content-between small mt-2 mb-1"><span class="text-muted">Weir, Weir OVF and input pump (shaded = up / on)</span></div>
      <div class="run-lane-stats small mb-1" id="run-lane-stats"></div>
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
  // Sorted copy: the averages and switch counts assume time order.
  const points = getChartData().filter(p => p.timestamp >= cutoff).sort((a, b) => a.timestamp - b.timestamp);
  const raw = points.filter(p => Number.isFinite(p.Vacuum_STATE)).map(p => ({ x: p.timestamp, y: p.Vacuum_STATE }));
  vacuumChart.data.datasets[0].data = raw;
  vacuumChart.data.datasets[1].data = rollingMean(raw, SMOOTH_MS);
  vacuumChart.data.datasets[2].data = points.filter(p => Number.isFinite(p.Vacuum_SETPOINT)).map(p => ({ x: p.timestamp, y: p.Vacuum_SETPOINT }));
  const lastAvg = vacuumChart.data.datasets[1].data.at(-1)?.y;
  const lastSp = vacuumChart.data.datasets[2].data.at(-1)?.y;
  root.querySelector('#run-vac-now').innerHTML = Number.isFinite(lastAvg) ? `now <strong>${lastAvg.toFixed(1)}</strong> cmH\u2082O${Number.isFinite(lastSp) ? ` \u00b7 SP <strong>${lastSp}</strong> %` : ''}` : '';
  root.querySelector('#run-lane-stats').innerHTML = LANES.map(lane => laneStats(lane, points, now)).join('');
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

/** Time-windowed rolling mean of {x, y} points (sorted by x). */
function rollingMean(series, windowMs) {
  const out = [];
  let start = 0;
  let sum = 0;
  for (let i = 0; i < series.length; i++) {
    sum += series[i].y;
    while (series[i].x - series[start].x > windowMs) { sum -= series[start].y; start += 1; }
    out.push({ x: series[i].x, y: sum / (i - start + 1) });
  }
  return out;
}

/** Current state, time spent up/on, and switches per minute over the visible window. */
function laneStats(lane, points, now) {
  const states = points.filter(p => p[lane.key] !== undefined).map(p => ({ t: p.timestamp, s: laneState(lane, p[lane.key]) })).filter(p => Number.isFinite(p.s));
  if (!states.length) return `<span class="run-lane-chip" style="--lane:${lane.color}">${lane.label} \u2014</span>`;
  let switches = 0;
  let upMs = 0;
  for (let i = 1; i < states.length; i++) {
    if (states[i].s !== states[i - 1].s) switches += 1;
    if (states[i - 1].s === 1) upMs += states[i].t - states[i - 1].t;
  }
  const spanMs = Math.max(1, states.at(-1).t - states[0].t);
  const current = states.at(-1).s === 1 ? (lane.float ? 'UP' : 'ON') : (lane.float ? 'DOWN' : 'OFF');
  const perMin = switches / (spanMs / 60_000);
  return `<span class="run-lane-chip" style="--lane:${lane.color}">${lane.label} <strong>${current}</strong> \u00b7 ${Math.round((100 * upMs) / spanMs)}% ${lane.float ? 'up' : 'on'} \u00b7 ${perMin < 10 ? perMin.toFixed(1) : Math.round(perMin)} switches/min</span>`;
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
        { label: 'Vacuum raw', data: [], borderColor: 'rgba(76,141,255,0.25)', backgroundColor: 'rgba(76,141,255,0.25)', borderWidth: 1, pointRadius: 0, yAxisID: 'yVacuum' },
        { label: 'Vacuum 10 s avg (cmH\u2082O)', data: [], borderColor: '#4c8dff', backgroundColor: '#4c8dff', borderWidth: 2.5, pointRadius: 0, yAxisID: 'yVacuum' },
        { label: 'Vac setpoint (%)', data: [], borderColor: '#34d399', backgroundColor: '#34d399', borderWidth: 2, borderDash: [6, 4], pointRadius: 0, stepped: true, yAxisID: 'ySetpoint' }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: time,
        yVacuum: { position: 'left', grid: { color: GRID }, ticks: { color: TICK, font: { size: 10 } }, title: { display: true, text: 'cmH\u2082O', color: TICK } },
        // Fixed from 0 so a constant setpoint is a flat line, not its own zoomed-in squiggle.
        ySetpoint: { position: 'right', min: 0, suggestedMax: 40, grid: { drawOnChartArea: false }, ticks: { color: TICK, font: { size: 10 } }, title: { display: true, text: 'SP %', color: TICK } }
      },
      plugins: { legend }
    }
  });
  lanesChart = new Chart(document.getElementById('run-chart-lanes'), {
    type: 'line',
    data: {
      // Filled down to each lane's own baseline: dense switching reads as a shaded band, not slivers.
      datasets: LANES.map((lane, index) => ({ label: lane.label, data: [], borderColor: lane.color, backgroundColor: `${lane.color}55`, borderWidth: 1, pointRadius: 0, stepped: true, spanGaps: true, fill: { value: index * 2 } }))
    },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: time,
        y: {
          min: -0.2, max: LANES.length * 2 - 0.8, grid: { display: false },
          afterBuildTicks: axis => { axis.ticks = LANES.map((_, index) => ({ value: index * 2 + 0.5 })); },
          ticks: { color: TICK, font: { size: 11 }, callback: value => LANES[Math.round((Number(value) - 0.5) / 2)]?.label ?? '' }
        }
      },
      plugins: { legend: { display: false } }
    }
  });
}

function readWindow() {
  try {
    const stored = Number(localStorage.getItem(WINDOW_KEY));
    return WINDOW_OPTIONS.includes(stored) ? stored : 5;
  } catch (_) { return 5; }
}
