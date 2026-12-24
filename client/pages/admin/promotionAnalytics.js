import Chart from 'chart.js/auto';
import { createChartSafely, drawCrosshair } from '../../lib/dashboardCharts';

const METRICS = [
  { key: 'requests', title: 'Requests', color: '#3987e5', hint: 'Times this promotion was sent to the website or app' },
  { key: 'impressions', title: 'Impressions', color: '#199e70', hint: 'Times this promotion was shown on screen' },
  { key: 'clicks', title: 'Clicks', color: '#d95926', hint: 'Times someone opened the link' },
];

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

export default function PromotionAnalytics(data, id) {
  const section = element('section', 'promotion-analytics');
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
  section.append(tiles);

  if (!METRICS.some(({ key }) => data?.recent?.[key])) {
    section.append(element('p', 'promotion-empty', 'Nothing counted in the last 30 days.'));
    return section;
  }

  const chartBox = element('div', 'promotion-chart');
  chartBox.id = `promotion-chart-${id}`;
  const plot = element('div', 'promotion-plot');
  const canvas = element('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Daily requests, impressions and clicks over the last 30 days, UTC');
  plot.append(canvas);
  chartBox.append(
    element('p', 'promotion-chart-caption', 'Requests vs impressions vs clicks per day · UTC · select a number above to hide its line'),
    plot,
  );
  section.append(chartBox);
  chart = createChartSafely({
    createChart: () => new Chart(canvas, chartConfig(data.daily || [], hidden)),
    onError: (error) => {
      console.error('Failed to render the promotion chart', error);
      plot.replaceChildren(element('div', 'chart-error', 'Chart unavailable'));
    },
  });

  const groups = element('div', 'promotion-breakdowns');
  const detailIds = [chartBox.id];
  for (const [key, title] of BREAKDOWNS) {
    const group = breakdown(title, data[key] || [], key === 'origins');
    if (key !== 'origins') {
      group.className = 'promotion-breakdown-detail';
      group.id = `promotion-${key}-${id}`;
      detailIds.push(group.id);
    }
    groups.append(group);
  }
  section.append(groups, analyticsToggle(section, detailIds));
  return section;
}

/** Chart.js keeps every chart alive until it is destroyed, so call this before removing cards. */
export function destroyCharts(root) {
  for (const canvas of root.querySelectorAll('canvas')) Chart.getChart(canvas)?.destroy();
}

function metricTile({ key, title, color, hint }, data, visible, onToggle) {
  const recent = data?.recent?.[key] || 0;
  const total = data?.total?.[key] || 0;
  const tile = element('button', 'promotion-metric');
  tile.type = 'button';
  tile.title = hint;
  tile.dataset.metric = key;
  tile.style.setProperty('--metric-color', color);
  tile.setAttribute('aria-pressed', String(visible));
  tile.append(element('span', 'promotion-metric-name', title), element('strong', '', recent.toLocaleString()));
  if (total !== recent) tile.append(element('small', '', `${total.toLocaleString()} all time`));
  tile.onclick = () => {
    const next = tile.getAttribute('aria-pressed') !== 'true';
    tile.setAttribute('aria-pressed', String(next));
    onToggle(next);
  };
  return tile;
}

function breakdown(title, rows, isOrigin) {
  const group = element('div');
  const table = element('table');
  const head = element('thead');
  const headRow = element('tr');
  headRow.append(element('th', '', title), ...METRICS.map((metric) => element('th', '', metric.title)));
  head.append(headRow);
  const body = element('tbody');
  for (const row of rows) {
    const line = element('tr');
    const name = element('th', '', isOrigin ? sourceLabels.get(row.name) || row.name : row.name);
    name.scope = 'row';
    if (isOrigin) name.title = row.name;
    line.append(name, ...METRICS.map(({ key }) => element('td', '', (row[key] || 0).toLocaleString())));
    body.append(line);
  }
  table.append(head, body);
  group.append(table);
  return group;
}

function analyticsToggle(section, detailIds) {
  const toggle = element('button', 'promotion-analytics-toggle', 'More analytics');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', detailIds.join(' '));
  toggle.onclick = () => {
    const expanded = section.classList.toggle('is-expanded');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? 'Less analytics' : 'More analytics';
  };
  return toggle;
}

export function chartConfig(daily, hidden = new Set()) {
  const muted = 'rgba(255, 255, 255, 0.5)';
  return {
    type: 'line',
    data: {
      labels: daily.map(({ day }) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })),
      datasets: METRICS.map(({ key, title, color }) => {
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
