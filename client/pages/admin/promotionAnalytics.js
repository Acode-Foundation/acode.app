import Chart from 'chart.js/auto';
import { Button, Disclosure, Notice, Panel } from 'components/ui';
import { drawChart, POINT_CLIP } from 'components/ui/charts';
import { themeColor } from 'lib/theme';
import { drawCrosshair } from '../../lib/dashboardCharts';

/**
 * Only one is shown at a time: there are so many more impressions that clicks would be a flat line beside them, and the
 * click rate is a share of them, not a count.
 */
const METRICS = [
  { key: 'clicks', title: 'Clicks', color: '#d95926', hint: 'Times someone opened the link' },
  { key: 'impressions', title: 'Impressions', color: '#199e70', hint: 'Times this promotion was shown on screen' },
  { key: 'rate', title: 'Click rate', color: '#8b6fe8', hint: 'Clicks per impression, of the days on which impressions were counted' },
];
const RATE = METRICS[2];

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

// Kept outside the cards so that a refresh or an edit doesn't change what is shown.
const shownMetrics = new Map();
let requestsOpen = false;

/**
 * Clicks of one promotion, or its impressions once they are chosen.
 * `update(data)` shows new counts without losing focus, hover or the choice. It returns false if the section has to be
 * created again.
 */
export default function PromotionAnalytics(data, id) {
  const section = element('div', 'promotion-analytics');
  section.append(element('h4', '', 'Last 30 days'));
  let latest = data;
  const shown = () => METRICS.find(({ key }) => key === shownMetrics.get(id)) || METRICS[0];

  const tiles = element('div', 'promotion-metrics');
  for (const metric of METRICS) {
    tiles.append(
      metricTile(metric, data, metric === shown(), () => {
        shownMetrics.set(id, metric.key);
        for (const tile of tiles.querySelectorAll('[data-metric]')) {
          tile.setAttribute('aria-pressed', String(tile.dataset.metric === metric.key));
        }
        show();
      }),
    );
  }
  section.append(tiles);

  const chartBox = chartSection(
    `promotion-chart-${id}`,
    `${shown().title} per day · UTC`,
    `Daily ${shown().title.toLowerCase()} over the last 30 days, UTC`,
    () => chartConfig(latest?.daily || [], [shown()]),
  );
  section.append(chartBox.box);
  const { groups, detailIds } = breakdowns(data, [shown()], id);
  section.append(groups, analyticsToggle(section, [chartBox.box.id, ...detailIds]));
  section.update = (next) => {
    for (const { key } of METRICS) updateMetric(tiles.querySelector(`[data-metric=${key}]`), key, next);
    latest = next;
    show();
    return true;
  };
  return section;

  function show() {
    const { title } = shown();
    chartBox.box.firstElementChild.textContent = `${title} per day · UTC`;
    chartBox.canvas.setAttribute('aria-label', `Daily ${title.toLowerCase()} over the last 30 days, UTC`);
    chartBox.draw();
    groups.replaceChildren(...breakdowns(latest, [shown()], id).groups.childNodes);
  }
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
  let daily = requests.daily || [];
  const { box, draw } = chartSection(
    'promotion-chart-requests',
    'Requests per day · UTC',
    'Daily promotion list requests over the last 30 days, UTC',
    () => chartConfig(daily, REQUESTS),
  );
  const { groups } = breakdowns(requests, REQUESTS, 'requests');
  details.append(box, groups);
  section.update = (counts) => {
    updateNumber(counts);
    daily = counts.daily || [];
    draw();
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

/**
 * The click rate of one day or of one source, under the same rules. A source has its clicks since impressions are counted
 * as `ratedClicks`, or its rate would include clicks that the rate of all leaves out.
 */
function rateOf({ impressions, clicks, ratedClicks = clicks }) {
  return impressions && (ratedClicks || 0) <= impressions ? (ratedClicks || 0) / impressions : null;
}

function formatRate(rate) {
  return rate === null ? '—' : `${(rate * 100).toFixed(rate < 0.1 ? 2 : 1)}%`;
}

/** Days with clicks from before impressions were counted are not in the rate, so the tile says since when it counts. */
function rateSince(data) {
  const daily = data?.daily || [];
  const start = daily.findIndex(({ impressions }) => impressions != null);
  if (!daily.slice(0, Math.max(start, 0)).some(({ clicks }) => clicks)) return '';
  return `since ${new Date(daily[start].day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
}

function chartSection(id, caption, label, createConfig) {
  const box = element('div', 'promotion-chart');
  box.id = id;
  const plot = element('div', 'chart-container chart-container--small');
  const canvas = element('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label);
  plot.append(canvas);
  box.append(element('p', 'promotion-chart-caption', caption), plot);
  const draw = () => drawChart(canvas, createConfig, caption);
  draw();
  return { box, canvas, draw };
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

function metricTile({ key, title, color, hint }, data, pressed, onChoose) {
  const tile = element('button', `promotion-metric inset${key === RATE.key ? ' promotion-rate' : ''}`);
  tile.type = 'button';
  tile.title = hint;
  tile.dataset.metric = key;
  tile.style.setProperty('--metric-color', color);
  tile.setAttribute('aria-pressed', String(pressed));
  tile.append(element('span', 'promotion-metric-name', title), element('strong'));
  updateMetric(tile, key, data);
  tile.onclick = () => {
    if (tile.getAttribute('aria-pressed') !== 'true') onChoose();
  };
  return tile;
}

function updateMetric(tile, key, data) {
  tile.querySelector('small')?.remove();
  if (key === RATE.key) {
    tile.querySelector('strong').textContent = formatRate(clickRate(data));
    const since = rateSince(data);
    if (since) tile.append(element('small', '', since));
    return;
  }
  const recent = data?.recent?.[key] || 0;
  const total = data?.total?.[key] || 0;
  tile.querySelector('strong').textContent = recent.toLocaleString();
  if (total !== recent) tile.append(element('small', '', `${total.toLocaleString()} all time`));
}

function breakdown(title, allRows, isOrigin, metrics) {
  const [{ key: first }] = metrics;
  // The rate of a source needs its impressions. One with more clicks than impressions has clicks of older apps: unknown.
  const isRate = first === RATE.key;
  const size = (row) => (isRate ? (rateOf(row) ?? -1) : row[first]);
  const rows = allRows.filter((row) => (isRate ? row.impressions : row[first])).sort((a, b) => size(b) - size(a));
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
    line.append(name, ...metrics.map(({ key }) => element('td', '', key === RATE.key ? formatRate(rateOf(row)) : (row[key] || 0).toLocaleString())));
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

export function chartConfig(daily, metrics) {
  const muted = () => themeColor('--page-muted');
  const isRate = metrics[0]?.key === RATE.key;
  return {
    type: 'line',
    data: {
      labels: daily.map(({ day }) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })),
      datasets: metrics.map(({ key, title, color }) => {
        // Null means the metric wasn't counted yet that day, so its line starts later.
        // The rate is in percent, and missing on a day without impressions.
        const values = daily.map((row) => (key === RATE.key ? percent(rateOf(row)) : (row[key] ?? null)));
        const isLonePoint = values.filter((value) => value !== null).length === 1;
        return {
          label: title,
          data: values,
          borderColor: color,
          backgroundColor: color,
          borderWidth: 2,
          pointRadius: isLonePoint ? 4 : 0,
          pointHoverRadius: 5,
          clip: POINT_CLIP,
        };
      }),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ({ dataset, raw }) => `${dataset.label}: ${isRate ? `${raw.toLocaleString()}%` : raw.toLocaleString()}` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: muted, maxTicksLimit: 6, maxRotation: 0 } },
        y: {
          beginAtZero: true,
          grid: { color: () => themeColor('--page-line') },
          ticks: isRate
            ? { color: muted, maxTicksLimit: 5, callback: (value) => `${value.toLocaleString()}%` }
            : { color: muted, precision: 0, maxTicksLimit: 5 },
        },
      },
    },
    plugins: [{ id: 'crosshair', afterDatasetsDraw: (chart) => drawCrosshair(chart) }],
    // Rates of days can't be added up.
    zoom: { size: daily.length, sum: isRate ? undefined : (count) => count.toLocaleString() },
  };
}

/** Two decimals are enough for a line. */
function percent(rate) {
  return rate === null ? null : Math.round(rate * 10000) / 100;
}

function element(tagName, className = '', text = '') {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
