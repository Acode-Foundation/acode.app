import Chart from 'chart.js/auto';
import { createChartSafely, drawCrosshair } from '../../lib/dashboardCharts';
import { markEmptyChart } from './empty';
import { Button, Disclosure, Notice, Panel } from './ui';

const METRICS = [
  { key: 'impressions', title: 'Impressions', color: '#199e70', hint: 'Times this promotion was shown on screen' },
  { key: 'clicks', title: 'Clicks', color: '#d95926', hint: 'Times someone opened the link' },
];

const REQUESTS = [{ key: 'requests', title: 'Requests', color: '#3987e5', hint: 'Times the website or an app loaded the promotion list' }];

const BREAKDOWNS = [
  ['origins', 'Source'],
  ['devices', 'Device type'],
  ['operatingSystems', 'Operating system'],
];

const sourceLabels = new Map([
  ['https://localhost', 'Android app'],
  ['https://acode.app', 'Website'],
  ['acode://localhost', 'iOS app'],
  ['unknown', 'Unknown'],
]);

// Kept outside the cards so that a refresh or an edit doesn't bring hidden lines back.
const hiddenMetrics = new Map();
let requestsOpen = false;

/**
 * Impressions compared with clicks for one promotion.
 * `update(data)` shows new counts without losing focus, hover or hidden lines. It returns false if the section
 * has to be created again.
 */
export default function PromotionAnalytics(data, id) {
  const section = element('div', 'promotion-analytics');
  section.append(element('h4', '', 'Last 30 days'));
  const hidden = hiddenMetrics.get(id) || new Set();
  hiddenMetrics.set(id, hidden);
  let chart;

  const tiles = element('div', 'promotion-metrics');
  for (const [index, metric] of METRICS.entries()) {
    tiles.append(
      metricTile(metric, data, !hidden.has(metric.key), (visible) => {
        if (visible) hidden.delete(metric.key);
        else hidden.add(metric.key);
        chart?.setDatasetVisibility(index, visible);
        chart?.update();
      }),
    );
  }
  tiles.append(clickRateTile(data));
  section.append(tiles);

  const chartBox = chartSection(
    `promotion-chart-${id}`,
    'Impressions vs clicks per day · UTC',
    'Daily impressions and clicks over the last 30 days, UTC',
    chartConfig(data?.daily || [], hidden),
  );
  chart = chartBox.chart;
  section.append(chartBox.box);
  const { groups, detailIds } = breakdowns(data, METRICS, id);
  section.append(groups, analyticsToggle(section, [chartBox.box.id, ...detailIds]));
  section.update = (next) => {
    for (const { key } of METRICS) updateMetric(tiles.querySelector(`[data-metric=${key}]`), key, next);
    tiles.querySelector('.promotion-rate strong').textContent = formatClickRate(next);
    updateChart(chart, next.daily, METRICS);
    groups.replaceChildren(...breakdowns(next, METRICS, id).groups.childNodes);
    return true;
  };
  return section;
}

/**
 * Requests for the list, which every promotion shares.
 * @param {object | null} requests Null when the counts could not be loaded
 */
export function PromotionRequests(requests) {
  const number = requests && element('div', 'promotion-requests-total');
  const section = Panel({
    title: 'List requests',
    text: 'The same for every sponsor',
    controls: number,
    className: 'promotion-requests',
  });
  section.update = () => false;
  if (!requests) {
    section.append(Notice({ text: 'Request counts could not be loaded.' }));
    return section;
  }
  const updateNumber = (counts) => {
    const shown = counts.recent?.requests || 0;
    const total = counts.total?.requests || 0;
    number.replaceChildren(element('strong', '', shown.toLocaleString()), element('small', '', 'last 30 days'));
    if (total !== shown) number.append(element('small', '', `${total.toLocaleString()} all time`));
  };
  updateNumber(requests);
  const details = Disclosure({ summary: 'Requests per day and by source', open: requestsOpen });
  const { box, chart } = chartSection(
    'promotion-chart-requests',
    'Requests per day · UTC',
    'Daily promotion list requests over the last 30 days, UTC',
    chartConfig(requests.daily || [], new Set(), REQUESTS),
  );
  const { groups } = breakdowns(requests, REQUESTS, 'requests');
  details.append(box, groups);
  section.update = (counts) => {
    updateNumber(counts);
    updateChart(chart, counts.daily, REQUESTS);
    groups.replaceChildren(...breakdowns(counts, REQUESTS, 'requests').groups.childNodes);
    return true;
  };
  details.ontoggle = () => {
    requestsOpen = details.open;
  };
  section.append(details);
  return section;
}

/**
 * Clicks per impression. App versions from before impressions were reported still send clicks, so days without
 * impressions are left out, and a rate above 100% is shown as unknown.
 * @returns {number | null}
 */
export function clickRate(data) {
  let impressions = 0;
  let clicks = 0;
  for (const day of data?.daily || []) {
    if (day.impressions == null) continue;
    impressions += day.impressions;
    clicks += day.clicks || 0;
  }
  return impressions && clicks <= impressions ? clicks / impressions : null;
}

function formatClickRate(data) {
  const rate = clickRate(data);
  return rate === null ? '—' : `${(rate * 100).toFixed(rate < 0.1 ? 2 : 1)}%`;
}

function clickRateTile(data) {
  const tile = element('div', 'promotion-metric promotion-rate inset');
  tile.append(element('span', 'promotion-metric-name', 'Click rate'), element('strong', '', formatClickRate(data)));
  const daily = data?.daily || [];
  const start = daily.findIndex(({ impressions }) => impressions != null);
  // Otherwise the rate looks wrong next to the clicks from before impressions were counted.
  if (daily.slice(0, Math.max(start, 0)).some(({ clicks }) => clicks)) {
    const since = new Date(daily[start].day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
    tile.append(element('small', '', `since ${since}`));
  }
  return tile;
}

function chartSection(id, caption, label, config) {
  const box = element('div', 'promotion-chart');
  box.id = id;
  const plot = element('div', 'chart-container chart-container--small');
  const canvas = element('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label);
  plot.append(canvas);
  box.append(element('p', 'promotion-chart-caption', caption), plot);
  markEmptyChart(canvas, config);
  const chart = createChartSafely({
    createChart: () => new Chart(canvas, config),
    onError: (error) => {
      console.error('Failed to render the promotion chart', error);
      plot.replaceChildren(element('div', 'chart-error', 'Chart unavailable'));
    },
  });
  return { box, chart };
}

function breakdowns(data, metrics, id) {
  const groups = element('div', 'promotion-breakdowns');
  const detailIds = [];
  for (const [key, title] of BREAKDOWNS) {
    const group = breakdown(title, data?.[key] || [], key === 'origins', metrics);
    group.className = 'inset';
    if (key !== 'origins') {
      group.classList.add('promotion-breakdown-detail');
      group.id = `promotion-${key}-${id}`;
      detailIds.push(group.id);
    }
    groups.append(group);
  }
  return { groups, detailIds };
}

/** Chart.js keeps every chart alive until it is destroyed, so call this before removing cards. */
export function destroyCharts(root) {
  for (const canvas of root.querySelectorAll('canvas')) Chart.getChart(canvas)?.destroy();
}

function metricTile({ key, title, color, hint }, data, visible, onToggle) {
  const tile = element('button', 'promotion-metric inset');
  tile.type = 'button';
  tile.title = hint;
  tile.dataset.metric = key;
  tile.style.setProperty('--metric-color', color);
  tile.setAttribute('aria-pressed', String(visible));
  tile.append(element('span', 'promotion-metric-name', title), element('strong'));
  updateMetric(tile, key, data);
  tile.onclick = () => {
    const next = tile.getAttribute('aria-pressed') !== 'true';
    tile.setAttribute('aria-pressed', String(next));
    onToggle(next);
  };
  return tile;
}

function updateMetric(tile, key, data) {
  const recent = data?.recent?.[key] || 0;
  const total = data?.total?.[key] || 0;
  tile.querySelector('strong').textContent = recent.toLocaleString();
  tile.querySelector('small')?.remove();
  if (total !== recent) tile.append(element('small', '', `${total.toLocaleString()} all time`));
}

function updateChart(chart, daily, metrics) {
  if (!chart) return;
  const config = chartConfig(daily || [], new Set(), metrics);
  const { labels, datasets } = config.data;
  markEmptyChart(chart.canvas, config);
  chart.data.labels = labels;
  // Only the values: the chart keeps track of hidden lines itself.
  for (const [index, { data }] of datasets.entries()) chart.data.datasets[index].data = data;
  chart.update('none');
}

function breakdown(title, rows, isOrigin, metrics) {
  const group = element('div');
  const table = element('table');
  const head = element('thead');
  const headRow = element('tr');
  headRow.append(element('th', '', title), ...metrics.map((metric) => element('th', '', metric.title)));
  head.append(headRow);
  const body = element('tbody');
  for (const row of rows) {
    const line = element('tr');
    const name = element('th', '', isOrigin ? sourceLabels.get(row.name) || row.name : row.name);
    name.scope = 'row';
    if (isOrigin) name.title = row.name;
    line.append(name, ...metrics.map(({ key }) => element('td', '', (row[key] || 0).toLocaleString())));
    body.append(line);
  }
  if (!rows.length) {
    const line = element('tr');
    const cell = element('td', 'promotion-none', 'Nothing counted yet');
    cell.colSpan = metrics.length + 1;
    line.append(cell);
    body.append(line);
  }
  table.append(head, body);
  group.append(table);
  return group;
}

function analyticsToggle(section, detailIds) {
  const toggle = Button({ label: 'More analytics', variant: 'quiet', className: 'promotion-analytics-toggle' });
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', detailIds.join(' '));
  toggle.onclick = () => {
    const expanded = section.classList.toggle('is-expanded');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? 'Less analytics' : 'More analytics';
  };
  return toggle;
}

export function chartConfig(daily, hidden = new Set(), metrics = METRICS) {
  const muted = 'rgba(255, 255, 255, 0.5)';
  return {
    type: 'line',
    data: {
      labels: daily.map(({ day }) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })),
      datasets: metrics.map(({ key, title, color }) => {
        // Null means the metric wasn't counted yet that day, so its line starts later.
        const values = daily.map((row) => row[key] ?? null);
        const isLonePoint = values.filter((value) => value !== null).length === 1;
        return {
          label: title,
          data: values,
          hidden: hidden.has(key),
          borderColor: color,
          backgroundColor: color,
          borderWidth: 2,
          pointRadius: isLonePoint ? 4 : 0,
          pointHoverRadius: 5,
        };
      }),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ({ dataset, raw }) => `${dataset.label}: ${raw.toLocaleString()}` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: muted, maxTicksLimit: 6, maxRotation: 0 } },
        y: { beginAtZero: true, grid: { color: 'rgba(255, 255, 255, 0.06)' }, ticks: { color: muted, precision: 0, maxTicksLimit: 5 } },
      },
    },
    plugins: [{ id: 'crosshair', afterDatasetsDraw: (chart) => drawCrosshair(chart) }],
  };
}

function element(tagName, className = '', text = '') {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
