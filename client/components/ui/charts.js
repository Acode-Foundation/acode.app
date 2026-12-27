import Chart from 'chart.js/auto';
import { createChartSafely, drawBarValueLabels, drawCrosshair } from 'lib/dashboardCharts';
import { reducedMotion } from 'lib/efficiency';
import { formatCompactNumber, formatExactNumber } from 'lib/formatNumber';
import { onThemeChange, themeColor } from 'lib/theme';
import { getZoom, setupZoom } from './chartZoom';
import { markEmptyChart } from './empty';
import { groupDays, lastPoints, visiblePoints } from './zoom';

// Read each time a chart is drawn, so that it follows the theme.
const MUTED = () => themeColor('--page-muted');
const GRID = () => themeColor('--page-line');
/** What each canvas shows, to draw it again when it is zoomed. */
const latest = new WeakMap();

onThemeChange(() => {
  for (const chart of Object.values(Chart.instances)) chart.update('none');
});

/**
 * Draws a chart, or updates the one that is there without an animation. A configuration with `zoom` can be zoomed and
 * moved: `{ size, initial? }` is the number of points and how many of the last ones are shown at first. With `days` ('YYYY-MM-DD' of each point) the range
 * includes years where needed. A canvas that gets other data later, such as another time range, needs a `source` that names
 * it, or the part that was zoomed stays. A chart that groups
 * its points itself also returns the `range` that it shows.
 * @param {HTMLCanvasElement} canvas
 * @param {(view?: { from: number, to: number }) => object} createConfig Gets the part that is shown
 * @param {string} label
 */
export function drawChart(canvas, createConfig, label) {
  let instance;
  createChartSafely({
    createChart: () => {
      instance = Chart.getChart(canvas);
      canvas.parentElement?.querySelector('.chart-error')?.remove();
      canvas.parentElement?.classList.remove('chart-container--error');
      const config = zoomed(canvas, createConfig, label);
      markEmptyChart(canvas, config);
      if (reducedMotion()) config.options = { ...config.options, animation: false };
      if (!instance) return new Chart(canvas, config);
      instance.data = config.data;
      instance.options = config.options;
      if (instance.config.plugins) instance.config.plugins.splice(0, instance.config.plugins.length, ...(config.plugins || []));
      instance.update('none');
      return instance;
    },
    onError: (error) => {
      console.error(`Failed to render ${label} chart`, error);
      instance?.destroy();
      showChartFallback(canvas);
    },
  });
}

function zoomed(canvas, createConfig, label) {
  let zoom = canvas.parentElement && getZoom(canvas);
  const { zoom: settings, ...config } = createConfig(zoom?.view());
  if (!settings?.size || !canvas.parentElement) return config;
  zoom ||= setupZoom(canvas, {
    label,
    getChart: () => Chart.getChart(canvas),
    redraw: () => drawChart(canvas, latest.get(canvas), label),
  });
  latest.set(canvas, createConfig);
  zoom.update(settings);
  if (settings.range) return config;
  const { labels } = config.data;
  const { first, last } = visiblePoints(zoom.view(), settings.size);
  config.options.scales.x.min = first;
  config.options.scales.x.max = last;
  const { days } = settings;
  zoom.update({ ...settings, range: days ? dayRange(days[first], days[last]) : `${labels[first]} – ${labels[last]}` });
  return config;
}

function showChartFallback(canvas) {
  const container = canvas?.parentElement;
  if (!container) return;

  const message = document.createElement('div');
  message.className = 'chart-error';
  message.textContent = 'Chart unavailable';
  container.classList.add('chart-container--error');
  container.querySelector('.chart-error')?.remove();
  container.append(message);
}

/** @param {{ month: string }[]} rows 'YYYY-MM' */
const monthLabels = (rows) =>
  rows.map(({ month }) => new Date(`${month}-01`).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' }));

const dayLabel = (day) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** From one day to another, with the years if they are not the same. */
function dayRange(from, to) {
  const year = (day) => (from.slice(0, 4) === to.slice(0, 4) ? '' : ` ${day.slice(0, 4)}`);
  return `${dayLabel(from)}${year(from)} – ${dayLabel(to)}${year(to)}`;
}

/**
 * Amounts per month in INR, stacked if there are several series.
 * @param {object[]} rows
 * @param {{ key: string, label: string, color: string }[]} series
 */
export function monthlyAmountsConfig(rows, series) {
  const options = chartBaseOptions({ currency: true });
  if (series.length > 1) {
    options.plugins.legend = { position: 'bottom', labels: chartLegendLabels() };
    options.plugins.tooltip.callbacks.footer = (items) =>
      `Total: ${formatExactNumber(
        items.reduce((total, { raw }) => total + raw, 0),
        { currency: true },
      )}`;
    options.scales.x.stacked = true;
    options.scales.y.stacked = true;
  }
  options.interaction = { mode: 'index', intersect: false };
  options.scales.x.grid.display = false;
  return {
    type: 'bar',
    data: {
      labels: monthLabels(rows),
      datasets: series.map(({ key, label, color }) => ({
        label,
        data: rows.map((row) => row[key]),
        backgroundColor: color,
        // The gap between stacked parts, in the colour of the card.
        borderColor: () => themeColor('--solid'),
        borderWidth: series.length > 1 ? { top: 2 } : 0,
        borderRadius: 4,
        maxBarThickness: 24,
      })),
    },
    options,
    zoom: { size: rows.length, initial: 12 },
  };
}

/** A count per day, from `{ day, count }`. */
export function dailyCountConfig(rows, label, color = '#3987e5') {
  const config = markRunning(areaConfig({ labels: rows.map(({ day }) => dayLabel(day)), values: rows.map(({ count }) => count), label, color }));
  return { ...config, zoom: { size: rows.length, initial: 30, days: rows.map(({ day }) => day) } };
}

/** The last period is not over yet, so a drop at its end is not a real one. */
function markRunning(config) {
  const [dataset] = config.data.datasets;
  dataset.segment = { borderDash: ({ p1DataIndex }) => (p1DataIndex === dataset.data.length - 1 ? [4, 4] : undefined) };
  return config;
}

const PERIOD_LABELS = {
  day: dayLabel,
  week: dayLabel,
  month: (day) => monthLabels([{ month: day.slice(0, 7) }])[0],
  year: (day) => day.slice(0, 4),
};

/**
 * New or total users. The points are days, weeks, months or years, depending on how much of the time is shown.
 * @param {{ start: string, before: number, counts: number[] }} growth
 * @param {'count' | 'total'} metric
 * @param {object} options
 * @param {number} options.days Shown at first
 * @param {{ from: number, to: number }} [options.view]
 */
export function growthConfig(growth, metric, { days, view }) {
  const size = growth.counts.length;
  const { period, points } = groupDays(growth, visiblePoints(view || lastPoints(size, days), size));
  const labels = points.map(({ start }) => PERIOD_LABELS[period](start));
  const config = areaConfig({
    labels,
    values: points.map((point) => point[metric]),
    label: metric === 'count' ? `New users per ${period}` : 'All users',
    color: '#3987e5',
  });
  const isDate = period === 'day' || period === 'week';
  const range = isDate ? dayRange(points[0].start, points.at(-1).start) : `${labels[0]} – ${labels.at(-1)}`;
  const running = !view || view.to >= size - 0.5;
  // Totals grow by a fraction, which a scale from zero would hide.
  config.options.scales.y.beginAtZero = metric === 'count';
  config.options.plugins.tooltip.callbacks.title = ([{ label, dataIndex }]) =>
    `${period === 'week' ? 'Week of ' : ''}${label}${running && dataIndex === points.length - 1 ? ' (so far)' : ''}`;
  if (metric === 'count' && running) markRunning(config);
  return { ...config, zoom: { size, initial: days, range: `${range}, per ${period}` } };
}

function areaConfig({ labels, values, label, color }) {
  const options = chartBaseOptions();
  options.interaction = { mode: 'index', intersect: false };
  options.scales.x.grid.display = false;
  options.scales.x.ticks.maxRotation = 0;
  options.scales.y.ticks.precision = 0;
  return {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label,
          data: values,
          borderColor: color,
          borderWidth: 2,
          backgroundColor: `${color}1a`,
          fill: true,
          tension: 0.25,
          cubicInterpolationMode: 'monotone',
          pointRadius: 0,
          pointHoverRadius: 5,
          pointBackgroundColor: color,
        },
      ],
    },
    options,
    plugins: [{ id: 'crosshair', afterDatasetsDraw: (chart) => drawCrosshair(chart) }],
  };
}

export function providerStatusChartConfig(rows) {
  const providerLabels = [...new Set(rows.map((r) => r.provider))];
  const statuses = [...new Set(rows.map((r) => r.status))];
  const colorMap = { Successful: '#22c55e', Failed: '#ef4444', Other: '#f59e0b' };
  const providerNameMap = { google_play: 'Google Play', razorpay: 'Razorpay' };

  const dataMap = {};
  for (const row of rows) {
    if (!dataMap[row.status]) dataMap[row.status] = {};
    dataMap[row.status][row.provider] = (dataMap[row.status][row.provider] || 0) + Number(row.count);
  }

  const datasets = statuses.map((status) => ({
    label: status,
    data: providerLabels.map((p) => dataMap[status]?.[p] || 0),
    backgroundColor: colorMap[status] || '#8a8a8f',
    borderColor: 'rgba(0,0,0,0.2)',
    borderWidth: 1,
  }));

  return {
    type: 'bar',
    data: {
      labels: providerLabels.map((p) => providerNameMap[p] || p),
      datasets,
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: chartLegendLabels(),
        },
        tooltip: {
          callbacks: {
            label: (context) => `${context.dataset.label}: ${formatExactNumber(context.raw)}`,
          },
        },
      },
      scales: {
        x: {
          ticks: { color: MUTED, font: { size: 11 }, maxTicksLimit: 6 },
          grid: { color: GRID },
        },
        y: {
          ticks: {
            color: MUTED,
            font: { size: 11 },
            callback: (value) => formatCompactNumber(value),
            maxTicksLimit: 6,
          },
          grid: { color: GRID },
          beginAtZero: true,
        },
      },
    },
    plugins: [
      {
        id: 'barValueLabels',
        afterDatasetsDraw(chart) {
          drawBarValueLabels(chart, formatCompactNumber);
        },
      },
    ],
  };
}

function chartBaseOptions({ currency = false } = {}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (context) => `${context.dataset.label}: ${formatExactNumber(context.raw, { currency })}`,
        },
      },
    },
    scales: {
      x: {
        ticks: { color: MUTED, font: { size: 11 }, maxTicksLimit: 6, autoSkip: true },
        grid: { color: GRID },
      },
      y: {
        ticks: {
          color: MUTED,
          font: { size: 11 },
          callback: (value) => formatCompactNumber(value, { currency }),
          maxTicksLimit: 6,
        },
        grid: { color: GRID },
        beginAtZero: true,
      },
    },
  };
}

function chartLegendLabels() {
  const compact = window.matchMedia('(max-width: 420px)').matches;
  return {
    color: MUTED,
    padding: compact ? 8 : 14,
    font: { size: compact ? 10 : 12 },
    boxWidth: compact ? 10 : 14,
    boxHeight: compact ? 10 : 14,
  };
}
