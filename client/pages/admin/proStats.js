import './proStats.scss';
import Chart from 'chart.js/auto';
import createRefreshButton from 'components/refreshButton';
import Ref from 'html-tag-js/ref';
import { createChartSafely } from 'lib/dashboardCharts';
import Card from './card';

const STEPS = [
  { key: 'view', title: 'Opened the page', icon: 'person' },
  { key: 'tap', title: 'Tapped buy', icon: 'shopping_cart' },
  { key: 'purchase', title: 'Bought Pro', icon: 'star' },
];

const LABELS = {
  ad: 'In place of an ad',
  settings: 'Settings',
  theme: 'Locked theme',
  icon: 'App icon picker',
  other: 'Other',
};

export default function ProStats({ signal }) {
  const root = <div className='admin-dashboard pro-stats' />;
  let ready = false;
  signal.addEventListener('abort', destroyCharts, { once: true });
  const refresh = createRefreshButton({ label: 'Refresh Pro numbers', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/pro-events', { signal });
      if (!res.ok) throw new Error('Failed to load Pro numbers');
      const stats = await res.json();
      if (signal.aborted) return false;
      render(stats);
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load Pro numbers', error);
      if (!ready) root.replaceChildren(<div className='error'>Failed to load Pro numbers. Use the refresh button to retry.</div>);
      return false;
    }
  }

  function render({ total, recent, daily, sources, platforms }) {
    destroyCharts();
    if (STEPS.every(({ key }) => !total[key])) {
      root.replaceChildren(<p className='pro-stats-note'>Nothing counted yet. Numbers appear once people use an app version that sends them.</p>);
      return;
    }
    const charts = STEPS.map(({ key, title }) => ({ key, title, canvas: Ref() }));
    root.replaceChildren(
      <div className='dashboard-grid'>
        {STEPS.map(({ key, title, icon }) => (
          <Card title={title} value={recent[key]} icon={icon} note={`${total[key].toLocaleString()} all time`} />
        ))}
      </div>,
      <Breakdown heading='Opened from' rows={sources} />,
      <Breakdown heading='Platform' rows={platforms} />,
      <div className='charts-grid'>
        {charts.map(({ title, canvas }) => (
          <div className='chart-card'>
            <h3>{title} per day</h3>
            <div className='chart-container chart-container--small'>
              <canvas ref={canvas} />
            </div>
          </div>
        ))}
      </div>,
      <p className='pro-stats-note'>
        Last 30 days, in UTC. Taps and purchases are credited to the place where the person first saw the page in the 7 days before. That does not
        prove the page caused the purchase. Purchases started on the website are not included.
      </p>,
    );
    for (const { key, title, canvas } of charts) {
      createChartSafely({
        createChart: () => new Chart(canvas.el, dailyChartConfig(daily, key, title)),
        onError: (error) => {
          console.error(`Failed to render the ${title} chart`, error);
          canvas.el.replaceWith(<div className='chart-error'>Chart unavailable</div>);
        },
      });
    }
  }

  function destroyCharts() {
    for (const canvas of root.querySelectorAll('canvas')) Chart.getChart(canvas)?.destroy();
  }
}

function Breakdown({ heading, rows }) {
  return (
    <div className='table-container'>
      <table className='info'>
        <thead>
          <tr>
            <th>{heading}</th>
            <th>Opened</th>
            <th>Tapped buy</th>
            <th>Bought</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ name, view, tap, purchase }) => (
            <tr>
              <td>{LABELS[name] || name}</td>
              <td>{view.toLocaleString()}</td>
              <td>{withShare(tap, view)}</td>
              <td>{withShare(purchase, view)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Credited taps and purchases can outnumber the views of a quiet period, where a share means nothing. */
function withShare(count, views) {
  if (!count || count > views) return count.toLocaleString();
  return `${count.toLocaleString()} (${((count / views) * 100).toFixed(1)}%)`;
}

function dailyChartConfig(daily, key, title) {
  const muted = 'rgba(255, 255, 255, 0.5)';
  return {
    type: 'bar',
    data: {
      labels: daily.map(({ day }) => new Date(day).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })),
      datasets: [{ label: title, data: daily.map((row) => row[key]), backgroundColor: '#3b82f6', borderRadius: 4 }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: muted, maxTicksLimit: 6, maxRotation: 0 } },
        y: { beginAtZero: true, grid: { color: 'rgba(255, 255, 255, 0.06)' }, ticks: { color: muted, precision: 0, maxTicksLimit: 5 } },
      },
    },
  };
}
