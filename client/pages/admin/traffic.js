import { themeColor } from 'lib/theme';
import './traffic.scss';
import createRefreshButton from 'components/refreshButton';
import { Button, Facts, Legend, Notice, Panel, PanelHeading, Toolbar } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import Segments from 'components/ui/segments';
import { BOARDS } from 'components/ui/skeleton';
import { drawCrosshair } from 'lib/dashboardCharts';
import { scrollBehavior } from 'lib/efficiency';
import FailedRequests from './failedRequests';
import watchLive from './live';
import { formatBytes, formatDuration, formatRate } from './trafficFormat';

const RANGES = [
  { id: 'live', label: 'Live', title: 'last 5 minutes' },
  { id: '1h', label: '1 hour', title: 'last hour' },
  { id: '24h', label: '24 hours', title: 'last 24 hours' },
  { id: '7d', label: '7 days', title: 'last 7 days' },
  { id: '30d', label: '30 days', title: 'last 30 days' },
];
const UPDATES = { live: 'Updates every 5 seconds', '30d': 'Updates every 5 minutes' };
const BLUE = '#3987e5';
const ORANGE = '#d95926';

const perSecond = (key) => (point) => (point.seconds ? point[key] / point.seconds : null);
const perMinute = (key) => (point) => (point.seconds ? (point[key] / point.seconds) * 60 : null);
const value = (key) => (point) => point[key] ?? null;
const percent = (number) => `${Number(number).toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
const CHARTS = [
  {
    title: 'Requests per second',
    format: formatRate,
    series: [
      { label: 'API', color: BLUE, read: perSecond('api') },
      { label: 'Website', color: ORANGE, read: perSecond('web') },
    ],
  },
  {
    title: 'Bandwidth',
    format: (bytes) => `${formatBytes(bytes)}/s`,
    series: [
      { label: 'Sent', color: BLUE, read: perSecond('bytesOut') },
      { label: 'Received', color: ORANGE, read: perSecond('bytesIn') },
    ],
  },
  {
    title: 'Response time',
    format: formatDuration,
    series: [
      { label: 'Typical (median)', color: BLUE, read: value('p50') },
      { label: 'Slowest 5% (p95)', color: ORANGE, read: value('p95') },
    ],
  },
  {
    title: 'Server load',
    format: percent,
    max: 100,
    series: [
      { label: 'CPU', color: BLUE, read: value('cpu') },
      { label: 'Memory', color: ORANGE, read: value('memory') },
    ],
  },
  {
    title: 'Failed requests per minute',
    format: formatRate,
    series: [
      { label: 'Refused or not found (4xx)', color: BLUE, read: perMinute('clientErrors') },
      { label: 'Server errors (5xx)', color: ORANGE, read: perMinute('serverErrors') },
    ],
  },
];

const COLUMNS = [
  { id: 'requests', label: 'Requests', read: (row) => row.requests, format: (count) => count.toLocaleString() },
  { id: 'errors', label: 'Failed', read: (row) => row.errors, format: (count) => count.toLocaleString() },
  { id: 'time', label: 'Average time', read: (row) => row.duration / row.requests, format: formatDuration },
  { id: 'bytes', label: 'Data sent', read: (row) => row.bytesOut, format: formatBytes },
];
const ROWS = 15;
const COUNTRY_ROWS = 10;
const countryNames = new Intl.DisplayNames(undefined, { type: 'region', fallback: 'code' });

export default function Traffic({ signal }) {
  let range = 'live';
  let paused = false;
  let report = null;
  let requestController;
  let sort = 'requests';
  let apiOnly = false;
  let showAll = false;
  let showAllCountries = false;
  const openCountries = new Set();

  const status = <span className='traffic-status' role='status' />;
  const pause = <Button label='Pause' small={true} onclick={togglePause} />;
  const ranges = <Segments label='Time range' options={RANGES.map(({ id, label }) => [id, label])} value={range} onChange={setRange} />;
  const message = <Notice role='alert' hidden={true} text='Could not update. These are the last numbers received.' />;
  const board = createBoard({ signal, skeleton: BOARDS.traffic });
  const failures = <FailedRequests signal={signal} />;
  const countries = <Panel />;
  const endpoints = <Panel />;
  const root = (
    <div className='traffic'>
      <Toolbar>
        {ranges}
        <div className='traffic-live'>
          {status}
          {pause}
        </div>
      </Toolbar>
      {message}
      {board.root}
      <div className='panel-list' hidden={true}>
        {failures}
        {countries}
        {endpoints}
      </div>
    </div>
  );

  const refresh = createRefreshButton({ label: 'Refresh traffic', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    "Counted by all Node workers together, so bandwidth is what they send before any proxy compresses or caches it. This page's own updates are left out.",
    'Event loop delay is how long Node was too busy to start new work (p99, busiest worker). Open requests are being answered right now.',
    'Countries and regions are estimated from IP addresses, which are not stored. History is kept for a month.',
    'Failed requests are grouped by reason, with the latest five of each. Emails, tokens and everything after a “?” are removed, but a path can contain an account id.',
  ];
  watchLive({
    topic: 'traffic',
    param: () => range,
    // Closed tabs stay in memory, so only the one on screen is updated.
    isActive: () => !paused && root.isConnected,
    onData: show,
    signal,
  });
  signal.addEventListener(
    'abort',
    () => {
      requestController?.abort();
    },
    { once: true },
  );
  updateStatus();
  refresh.run(false);
  return root;

  async function load() {
    requestController?.abort();
    requestController = new AbortController();
    const { signal: requestSignal } = requestController;
    const requested = range;
    try {
      const res = await fetch(`/api/admin/live?topic=traffic&param=${requested}`, { signal: requestSignal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (requestSignal.aborted || signal.aborted) return false;
      show(data);
      failures.load(range, true);
      return true;
    } catch (error) {
      if (requestSignal.aborted || signal.aborted) return false;
      console.error('Failed to load traffic', error);
      if (report) message.hidden = false;
      else board.showError('Failed to load traffic. Refresh to try again.');
      return false;
    }
  }

  function show(data) {
    report = data;
    message.hidden = true;
    countries.parentElement.hidden = false;
    render();
    failures.load(range);
  }

  function setRange(id) {
    range = id;
    showAll = false;
    showAllCountries = false;
    updateStatus();
    load();
  }

  function togglePause() {
    paused = !paused;
    updateStatus();
    if (!paused) load();
  }

  function updateStatus() {
    pause.textContent = paused ? 'Resume' : 'Pause';
    status.dataset.paused = String(paused);
    if (paused) status.textContent = 'Paused';
    else status.textContent = UPDATES[range] || 'Updates every minute';
  }

  function render() {
    board.update([
      ...createTiles(),
      ...CHARTS.map((definition) => ({
        id: definition.title,
        chart: {
          title: definition.title,
          size: 'small',
          controls: <Legend series={definition.series} />,
          config: () => chartConfig(definition, report),
        },
      })),
      { id: 'server', node: createServer() },
    ]);
    renderCountries();
    renderEndpoints();
  }

  function createTiles() {
    const { totals, points, server: load } = report;
    const { title } = RANGES.find(({ id }) => id === report.range);
    const requests = totals.api + totals.web;
    const failed = totals.clientErrors + totals.serverErrors;
    const isLive = report.range === 'live';
    const last = isLive ? points.at(-1) : totals;
    const rate = (amount) => (last.seconds ? amount / last.seconds : 0);
    return [
      tile(
        'earth',
        isLive ? 'Requests now' : 'Requests',
        isLive ? `${formatRate(rate(last.api + last.web))}/s` : requests.toLocaleString(),
        isLive ? `${requests.toLocaleString()} in the ${title}` : `${totals.api.toLocaleString()} to the API`,
      ),
      tile(
        'download',
        isLive ? 'Bandwidth now' : 'Data sent',
        isLive ? `${formatBytes(rate(last.bytesOut))}/s` : formatBytes(totals.bytesOut),
        isLive ? `${formatBytes(totals.bytesOut)} sent in the ${title}` : `${formatBytes(totals.bytesIn)} received`,
      ),
      tile(
        'access_time',
        'Response time',
        totals.p50 === null ? '—' : formatDuration(totals.p50),
        totals.p95 === null ? 'No requests' : `p95 ${formatDuration(totals.p95)}`,
      ),
      tile(
        'warning',
        'Failed requests',
        requests ? percent((failed / requests) * 100) : '—',
        `${totals.serverErrors.toLocaleString()} server ${totals.serverErrors === 1 ? 'error' : 'errors'}`,
        errorLevel(totals.serverErrors, requests),
        () => failures.scrollIntoView({ behavior: scrollBehavior(), block: 'start' }),
      ),
      tile('settings', 'CPU now', load.cpu === undefined ? '—' : percent(load.cpu), `Load ${formatLoad(load)}`, level(load.cpu)),
      tile(
        'save',
        'Memory now',
        load.memory === undefined ? '—' : percent(load.memory),
        load.totalMemory ? `${formatBytes(load.usedMemory)} of ${formatBytes(load.totalMemory)}` : '',
        level(load.memory),
      ),
    ];
  }

  function createServer() {
    const { server: load } = report;
    return (
      <Panel title='Server'>
        <Facts
          items={[
            { name: 'Workers', value: load.workers.toLocaleString(), hint: 'Node processes that share the requests' },
            { name: 'Open requests', value: load.openRequests.toLocaleString(), hint: 'Requests being answered right now' },
            {
              name: 'Event loop delay',
              value: load.loopDelay === undefined ? '—' : formatDuration(load.loopDelay),
              hint: 'How long Node was too busy to start new work (p99, busiest worker)',
            },
            { name: 'Node memory', value: load.processMemory ? formatBytes(load.processMemory) : '—', hint: 'Memory used by all workers together' },
            {
              name: 'Since last restart',
              value: load.startedAt ? formatDuration(Math.max(0, Date.now() - load.startedAt)) : '—',
              hint: 'Time since a worker last started',
            },
          ]}
        />
      </Panel>
    );
  }

  function renderCountries() {
    const total = report.totals.api + report.totals.web;
    const list = report.countries;
    const most = list[0]?.requests || 0;
    const rows = showAllCountries ? list : list.slice(0, COUNTRY_ROWS);
    const known = list.filter(({ country }) => country).length;
    const focused = countries.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    // Blocks of 10 minutes can start a little before the selected range, so shares use their own total.
    const sum = list.reduce((requests, entry) => requests + entry.requests, 0) || total || 1;
    countries.replaceChildren(
      <PanelHeading title='Countries and regions' controls={<small>{`${known.toLocaleString()} ${known === 1 ? 'country' : 'countries'}`}</small>} />,
      <div className='table-container'>
        <table className='info stacked-table numbers-table'>
          <thead>
            <tr>
              <th>Country</th>
              <th>Requests</th>
              <th>Share</th>
              <th>Failed</th>
              <th>Data sent</th>
            </tr>
          </thead>
          <tbody>
            {rows.length ? (
              rows.flatMap((entry) => countryRows(entry, sum, most))
            ) : (
              <tr>
                <td colSpan='5' className='empty-cell'>
                  No requests in this period
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>,
    );
    if (list.length > COUNTRY_ROWS) {
      countries.append(
        <Button
          label={showAllCountries ? 'Show fewer' : `Show all ${list.length}`}
          small={true}
          data-focus='more'
          onclick={() => {
            showAllCountries = !showAllCountries;
            renderCountries();
          }}
        />,
      );
    }
    if (focused) countries.querySelector(`[data-focus="${focused}"]`)?.focus({ preventScroll: true });
  }

  function countryRows(entry, sum, most) {
    const { country, regions } = entry;
    const name = country ? `${flag(country)} ${countryNames.of(country)}` : 'Unknown location';
    const hasRegions = regions.some(({ name: region }) => region !== 'Unknown region');
    const open = hasRegions && openCountries.has(country);
    const label = hasRegions ? (
      <button
        type='button'
        className='traffic-country'
        data-focus={country}
        aria-expanded={String(open)}
        onclick={() => {
          if (!openCountries.delete(country)) openCountries.add(country);
          renderCountries();
        }}
      >
        {name}
      </button>
    ) : (
      <span className='traffic-country'>{name}</span>
    );
    const cells = ({ requests, errors, bytesOut }) => [
      <td>{requests.toLocaleString()}</td>,
      <td>{percent((requests / sum) * 100)}</td>,
      <td>{errors.toLocaleString()}</td>,
      <td>{formatBytes(bytesOut)}</td>,
    ];
    const row = (
      <tr>
        <td>
          {label}
          <span className='share' aria-hidden='true'>
            <span style={{ width: `${(entry.requests / most) * 100}%` }} />
          </span>
        </td>
        {cells(entry)}
      </tr>
    );
    if (!open) return [row];
    return [
      row,
      ...regions.map((region) => (
        <tr className='traffic-region'>
          <td>{region.name}</td>
          {cells(region)}
        </tr>
      )),
    ];
  }

  function renderEndpoints() {
    const column = COLUMNS.find(({ id }) => id === sort);
    const matching = report.routes.filter(({ route }) => !apiOnly || /\/api|^API/.test(route)).sort((a, b) => column.read(b) - column.read(a));
    const rows = showAll ? matching : matching.slice(0, ROWS);
    const most = Math.max(...matching.map(column.read), 0);
    const focused = endpoints.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    endpoints.replaceChildren(
      <PanelHeading
        title='Endpoints'
        controls={
          <label>
            <input
              type='checkbox'
              data-focus='api'
              checked={apiOnly}
              onchange={(e) => {
                apiOnly = e.target.checked;
                renderEndpoints();
              }}
            />
            API only
          </label>
        }
      />,
      <div className='table-container'>
        <table className='info stacked-table numbers-table'>
          <thead>
            <tr>
              <th>Endpoint</th>
              {COLUMNS.map(({ id, label }) => (
                <th aria-sort={id === sort ? 'descending' : 'none'}>
                  <button
                    type='button'
                    data-focus={id}
                    title={`Sort by ${label.toLowerCase()}`}
                    onclick={() => {
                      sort = id;
                      renderEndpoints();
                    }}
                  >
                    {label}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length ? (
              rows.map((row) => (
                <tr>
                  <td>
                    {row.route}
                    <span className='share' aria-hidden='true'>
                      <span style={{ width: `${most ? (column.read(row) / most) * 100 : 0}%` }} />
                    </span>
                  </td>
                  {COLUMNS.map(({ read, format }) => (
                    <td>{format(read(row))}</td>
                  ))}
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan='5' className='empty-cell'>
                  No requests in this period
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>,
    );
    if (matching.length > ROWS) {
      endpoints.append(
        <Button
          label={showAll ? 'Show fewer' : `Show all ${matching.length}`}
          small={true}
          data-focus='more'
          onclick={() => {
            showAll = !showAll;
            renderEndpoints();
          }}
        />,
      );
    }
    if (focused) endpoints.querySelector(`[data-focus="${focused}"]`)?.focus({ preventScroll: true });
  }
}

/** Its `id` is what it is about, as the title depends on the range. */
function tile(icon, title, text, note, tone, onclick) {
  return { id: icon, node: <Card title={title} value={0} text={text} note={note} icon={icon} tone={tone} onclick={onclick} /> };
}

/** Two letters become a flag, or stay letters where the system has no flags. */
function flag(country) {
  return String.fromCodePoint(...[...country].map((letter) => 0x1f1a5 + letter.charCodeAt(0)));
}

/** Only server errors count: refused requests are usually bots or expired sign-ins. */
function errorLevel(errors, requests) {
  if (errors < 5) return undefined;
  const share = errors / requests;
  if (share >= 0.05) return 'bad';
  return share >= 0.01 ? 'warning' : undefined;
}

function level(share) {
  if (share >= 90) return 'bad';
  return share >= 75 ? 'warning' : undefined;
}

function formatLoad({ loadAverage, cores }) {
  if (loadAverage === undefined) return '—';
  return `${loadAverage.toFixed(2)} on ${cores} ${cores === 1 ? 'core' : 'cores'}`;
}

function formatTime(time, range) {
  const date = new Date(time);
  if (range === 'live') return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (range === '7d' || range === '30d')
    return date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function isAlone(values, index) {
  return values[index] != null && values[index - 1] == null && values[index + 1] == null;
}

function chartConfig({ series, format, max }, { points, range }) {
  const muted = () => themeColor('--page-muted');
  return {
    type: 'line',
    data: {
      labels: points.map(({ t }) => formatTime(t, range)),
      datasets: series.map(({ label, color, read }) => ({
        label,
        data: points.map(read),
        borderColor: color,
        backgroundColor: `${color}1a`,
        fill: true,
        borderWidth: 2,
        borderJoinStyle: 'round',
        // A point without neighbours has no line, for example on the first day.
        pointRadius: ({ dataset, dataIndex }) => (isAlone(dataset.data, dataIndex) ? 3 : 0),
        pointHoverRadius: 4,
        pointHitRadius: 12,
        pointBackgroundColor: color,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: { label: ({ dataset, raw }) => `${dataset.label}: ${format(raw)}` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: muted, font: { size: 11 }, maxTicksLimit: 5, maxRotation: 0 } },
        y: {
          beginAtZero: true,
          max,
          grid: { color: () => themeColor('--page-line') },
          ticks: { color: muted, font: { size: 11 }, maxTicksLimit: 5, callback: (tick) => format(tick) },
        },
      },
    },
    plugins: [{ id: 'crosshair', afterDatasetsDraw: (chart) => drawCrosshair(chart) }],
    zoom: { size: points.length, source: range },
  };
}
