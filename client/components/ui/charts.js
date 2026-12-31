import Chart from 'chart.js/auto';
import { createChartSafely, drawBarValueLabels, drawCrosshair } from 'lib/dashboardCharts';
import { reducedMotion } from 'lib/efficiency';
import { formatCompactNumber, formatExactNumber, formatRupees } from 'lib/formatNumber';
import { onThemeChange, themeColor } from 'lib/theme';
import { dock, onDockChange } from './chartReadout';
import { getZoom, setupZoom } from './chartZoom';
import { markEmptyChart } from './empty';
import { groupDays, lastPoints, visiblePoints } from './zoom';

// Read each time a chart is drawn, so that it follows the theme.
const MUTED = () => themeColor('--page-muted');
const GRID = () => themeColor('--page-line');
/** What each canvas shows, to draw it again when it is zoomed. */
const latest = new WeakMap();

Object.assign(Chart.defaults.font, { family: "'Instrument Sans', 'Montserrat', sans-serif", size: 11 });
Object.assign(Chart.defaults.plugins.tooltip, {
  backgroundColor: () => themeColor('--solid'),
  borderColor: () => themeColor('--page-line'),
  borderWidth: 1,
  titleColor: () => themeColor('--page-text'),
  bodyColor: () => themeColor('--page-text'),
  footerColor: () => themeColor('--page-text'),
  multiKeyBackground: 'transparent',
  padding: 10,
  boxPadding: 4,
  cornerRadius: 10,
  caretSize: 0,
  caretPadding: 10,
});

onThemeChange(() => {
  for (const chart of Object.values(Chart.instances)) chart.update('none');
});

onDockChange(() => {
  for (const { canvas } of Object.values(Chart.instances)) if (latest.has(canvas)) drawChart(canvas, ...latest.get(canvas));
});

/**
 * Draws a chart, or updates the one that is there without an animation. A configuration with `zoom` can be zoomed and
 * moved:
 * - `size` and `initial` are the number of points and how many of the last ones are shown at first
 * - `days` ('YYYY-MM-DD' of each point) lets the range include years where needed
 * - `sum` formats the total of the values, if they can be added up. Phones show it for the range (chartReadout.js)
 * - `lowest` gives the lowest value of a part, if values can be negative
 * - `source` names the data of a canvas that gets others later, such as another time range, or the zoomed part stays
 * - `range` is what is shown, from a chart that groups its points itself
 * One that can't be zoomed names what it shows with `shown: { range, sum? }` instead.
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
      // What was hidden with the legend stays hidden, but not where the legend can't show it again.
      if (config.options.plugins?.legend?.display !== false) {
        const hidden = new Set(instance.data.datasets.filter((_, index) => !instance.isDatasetVisible(index)).map(({ label }) => label));
        for (const dataset of config.data.datasets) if (hidden.has(dataset.label)) dataset.hidden = true;
      }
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
  const { zoom: settings, shown, ...config } = createConfig(zoom?.view());
  if (!canvas.parentElement) return config;
  latest.set(canvas, [createConfig, label]);
  if (!settings?.size) {
    dock(canvas, config, { range: '', ...shown, first: 0, last: config.data.labels.length - 1 });
    return config;
  }
  zoom ||= setupZoom(canvas, {
    label,
    getChart: () => Chart.getChart(canvas),
    redraw: () => drawChart(canvas, ...latest.get(canvas)),
  });
  zoom.update(settings);
  const { labels } = config.data;
  const { days, sum } = settings;
  if (settings.range) {
    dock(canvas, config, { range: settings.range, sum, first: 0, last: labels.length - 1 });
    return config;
  }
  const { first, last } = visiblePoints(zoom.view(), settings.size);
  config.options.scales.x.min = first;
  config.options.scales.x.max = last;
  // Refunds can put a bar slightly below zero, which doesn't need a whole step of the axis.
  const lowest = settings.lowest?.(first, last);
  if (lowest < 0) {
    const { y } = config.options.scales;
    y.min = lowest;
    y.ticks = { ...y.ticks, includeBounds: false };
  }
  const range = days ? dayRange(days[first], days[last]) : `${labels[first]} – ${labels[last]}`;
  zoom.update({ ...settings, range });
  dock(canvas, config, { range, sum, first, last });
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

/** Room for the point that is chosen, which is cut in half on the axis otherwise. What is outside of the range stays hidden. */
export const POINT_CLIP = { top: 6, right: 1, bottom: 6, left: 1 };

/** A light column behind the bars of the chosen month. */
const SELECTED_BAR = {
  id: 'selectedBar',
  beforeDatasetsDraw(chart) {
    const [active] = chart.getActiveElements();
    if (!active) return;
    const { ctx, chartArea, scales } = chart;
    const width = chartArea.width / (scales.x.max - scales.x.min + 1);
    ctx.save();
    ctx.fillStyle = GRID();
    ctx.fillRect(active.element.x - width / 2, chartArea.top, width, chartArea.height);
    ctx.restore();
  },
};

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
 * @param {({ month: string })[]} rows
 * @param {{ key: string, label: string, color: string }[]} series
 */
export function monthlyAmountsConfig(rows, series) {
  return amountsConfig(rows, series, { labels: monthLabels(rows), zoom: { initial: 12 } });
}

/** The same per day. @param {({ day: string })[]} rows @param {object[]} series @param {number} initial Days that are shown at first */
export function dailyAmountsConfig(rows, series, initial) {
  const days = rows.map(({ day }) => day);
  return amountsConfig(rows, series, { labels: days.map(dayLabel), zoom: { initial, days } });
}

function amountsConfig(rows, series, { labels, zoom }) {
  const options = chartBaseOptions({ currency: true });
  options.plugins.tooltip.callbacks.label = ({ dataset, raw }) => `${dataset.label}: ${formatRupees(raw)}`;
  if (series.length > 1) {
    options.plugins.legend = { position: 'bottom', labels: chartLegendLabels() };
    options.plugins.tooltip.callbacks.footer = (items) => `Total: ${formatRupees(items.reduce((total, { raw }) => total + raw, 0))}`;
    options.scales.x.stacked = true;
    options.scales.y.stacked = true;
    // Series without anything only make the tooltip longer.
    options.plugins.tooltip.filter = ({ raw }, _, items) => Boolean(raw) || items.every((item) => !item.raw);
  }
  options.interaction = { mode: 'index', intersect: false };
  options.scales.x.grid.display = false;
  options.scales.x.ticks.maxRotation = 0;
  const lowest = (first, last) =>
    Math.min(0, ...rows.slice(first, last + 1).map((row) => series.reduce((total, { key }) => total + Math.min(0, row[key]), 0)));
  return {
    type: 'bar',
    data: {
      labels,
      datasets: series.map(({ key, label, color }) => ({
        label,
        data: rows.map((row) => row[key]),
        backgroundColor: color,
        // Also for a caller that sets other colors.
        hoverBackgroundColor: (_, { backgroundColor }) => backgroundColor,
        // The gap between stacked parts, in the colour of the card.
        borderColor: () => themeColor('--solid'),
        borderWidth: series.length > 1 ? { top: 2 } : 0,
        borderRadius: 4,
        maxBarThickness: 24,
      })),
    },
    options,
    plugins: [SELECTED_BAR],
    zoom: { size: rows.length, sum: formatRupees, lowest, ...zoom },
  };
}

/** A count per day, from `{ day, count }`. */
export function dailyCountConfig(rows, label, color = '#3987e5') {
  const config = markRunning(areaConfig({ labels: rows.map(({ day }) => dayLabel(day)), values: rows.map(({ count }) => count), label, color }));
  return { ...config, zoom: { size: rows.length, initial: 30, sum: formatExactNumber, days: rows.map(({ day }) => day) } };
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
  const { period, points, running } = groupDays(growth, visiblePoints(view || lastPoints(size, days), size));
  const labels = points.map(({ start }) => PERIOD_LABELS[period](start));
  const config = areaConfig({
    labels,
    values: points.map((point) => point[metric]),
    label: metric === 'count' ? `New users per ${period}` : 'All users',
    color: '#3987e5',
  });
  const isDate = period === 'day' || period === 'week';
  const range = isDate ? dayRange(points[0].start, points.at(-1).start) : `${labels[0]} – ${labels.at(-1)}`;
  // Totals grow by a fraction, which a scale from zero would hide.
  config.options.scales.y.beginAtZero = metric === 'count';
  config.options.plugins.tooltip.callbacks.title = ([{ label, dataIndex }]) =>
    `${period === 'week' ? 'Week of ' : ''}${label}${running && dataIndex === points.length - 1 ? ' (so far)' : ''}`;
  if (metric === 'count' && running) markRunning(config);
  return { ...config, zoom: { size, initial: days, sum: metric === 'count' ? formatExactNumber : undefined, range: `${range}, per ${period}` } };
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
          clip: POINT_CLIP,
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
    shown: { range: 'Last 30 days', sum: formatExactNumber },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      // All bars of a provider at once.
      interaction: { mode: 'index', intersect: false },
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
          // For the number above the highest bar.
          grace: '10%',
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
