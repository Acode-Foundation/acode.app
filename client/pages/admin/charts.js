import Chart from 'chart.js/auto';
import { createChartSafely, drawBarValueLabels, drawCrosshair } from 'lib/dashboardCharts';
import { formatCompactNumber, formatExactNumber } from 'lib/formatNumber';
import { markEmptyChart } from './empty';

const MUTED = 'rgba(255,255,255,0.5)';
const GRID = 'rgba(255,255,255,0.06)';

/** Draws a chart, or updates the one that is there without an animation. */
export function drawChart(canvas, createConfig, label) {
  let instance;
  createChartSafely({
    createChart: () => {
      instance = Chart.getChart(canvas);
      canvas.parentElement?.querySelector('.chart-error')?.remove();
      canvas.parentElement?.classList.remove('chart-container--error');
      const config = createConfig();
      markEmptyChart(canvas, config);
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
        borderColor: '#1b1d23',
        borderWidth: series.length > 1 ? { top: 2 } : 0,
        borderRadius: 4,
        maxBarThickness: 24,
      })),
    },
    options,
  };
}

/** A count per day, from `{ day, count }`. */
export function dailyCountConfig(rows, label, color = '#3987e5') {
  return markRunning(areaConfig({ labels: rows.map(({ day }) => dayLabel(day)), values: rows.map(({ count }) => count), label, color }));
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
 * @param {{ start: string, count: number, total: number }[]} points
 * @param {'day' | 'week' | 'month' | 'year'} period
 * @param {'count' | 'total'} metric
 */
export function growthConfig(points, period, metric) {
  const config = areaConfig({
    labels: points.map(({ start }) => PERIOD_LABELS[period](start)),
    values: points.map((point) => point[metric]),
    label: metric === 'count' ? 'New users' : 'All users',
    color: '#3987e5',
  });
  // Totals grow by a fraction, which a scale from zero would hide.
  config.options.scales.y.beginAtZero = metric === 'count';
  config.options.plugins.tooltip.callbacks.title = ([{ label, dataIndex }]) =>
    `${period === 'week' ? 'Week of ' : ''}${label}${dataIndex === points.length - 1 ? ' (so far)' : ''}`;
  return metric === 'count' ? markRunning(config) : config;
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
    backgroundColor: colorMap[status] || '#8b5cf6',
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
    color: 'rgba(255,255,255,0.7)',
    padding: compact ? 8 : 14,
    font: { size: compact ? 10 : 12 },
    boxWidth: compact ? 10 : 14,
    boxHeight: compact ? 10 : 14,
  };
}
