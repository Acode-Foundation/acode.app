import { Badge, Facts, Legend, Notice, Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig, monthlyAmountsConfig } from 'components/ui/charts';
import { skeletonLine } from 'components/ui/skeleton';
import { formatExactNumber } from 'lib/formatNumber';
import { pluginIcon } from 'lib/pluginIcon';
import { themeColor } from 'lib/theme';
import moment from 'moment';

const DOWNLOADS_COLOR = '#3499fe';
const EARNINGS_COLOR = '#22c55e';
const ESTIMATED = '--chart-estimated';
const LEGEND = [
  { label: 'Settled', color: EARNINGS_COLOR },
  { label: 'Estimated', color: `var(${ESTIMATED})` },
];
const TOP_PLUGINS_LIMIT = 6;
const STATUS_LABELS = { 0: ['Pending', 'warning'], 2: ['Rejected', 'bad'] };

/**
 * Developer dashboard tab shown on the profile page to the owner (and admins). It is a board like those of the admin panel.
 * @param {object} props
 * @param {AbortSignal} props.signal Aborted when another page opens
 * @param {object} props.user Profile user
 * @param {object} props.stats Response of `/api/user/dashboard`
 * @param {HTMLElement} props.paymentMethods Payment methods list element
 */
export default function DeveloperDashboard({ signal, user, stats, paymentMethods }) {
  const board = createBoard({ signal });
  const { totals } = stats;
  const daily = (stats.history?.daily || stats.daily).map(({ date, count }) => ({ day: date, count }));
  const monthly = stats.history?.monthly || stats.monthly;
  const balance = <div className='payout-balance'>{[skeletonLine('45%', 24), skeletonLine('70%'), skeletonLine('100%', 8)]}</div>;

  board.update([
    ...cards(stats, user),
    {
      id: 'downloads',
      wide: true,
      chart: {
        title: 'Downloads per day',
        controls: <small>{`${formatExactNumber(totals.recentDownloads)} in ${stats.range} days`}</small>,
        config: () => dailyCountConfig(daily, 'Downloads', DOWNLOADS_COLOR),
      },
    },
    {
      id: 'earnings',
      wide: true,
      chart: {
        title: 'Earnings per month',
        href: `/earnings?user=${user.id}`,
        controls: <Legend series={LEGEND} />,
        note: reviewNote(stats),
        config: () => earningsConfig(monthly),
      },
    },
    { id: 'plugins', node: <TopPlugins plugins={stats.plugins} range={stats.range} /> },
    {
      id: 'payouts',
      node: (
        <Panel className='payout' title='Payouts' href={`/earnings?user=${user.id}`}>
          {balance}
          <div className='payout-methods'>
            <h4>Payment methods</h4>
            {paymentMethods}
          </div>
        </Panel>
      ),
    },
  ]);

  loadPayout();
  return board.root;

  async function loadPayout() {
    let unpaid = null;
    let reviewRequired = false;
    try {
      const res = await fetch(`/api/user/unpaid-earnings?user=${user.id}`);
      const json = await res.json();
      reviewRequired = res.status === 409;
      if (!json.error) unpaid = json;
    } catch {
      // handled by the empty payout state
    }
    balance.replaceChildren(...payout(unpaid, reviewRequired));
  }
}

/** Held months have no amount, and what they add up to isn't known either. */
function reviewNote(stats) {
  if (stats.monthly.some((row) => row.reviewRequired)) {
    return 'Some earnings are under review. Affected months are omitted from the chart.';
  }
  // The held month is older than the chart.
  if (stats.totals.lifetimeEarnings === null) {
    return 'Earnings of an earlier month are under review, so your lifetime total is not available yet.';
  }
  return undefined;
}

function cards({ totals, monthly, range }, user) {
  const thisMonth = monthly.at(-1);
  const month = moment({ year: thisMonth.year, month: thisMonth.month }).format('MMM YYYY');
  const held = thisMonth.reviewRequired;
  const heldTotal = totals.lifetimeEarnings === null;
  let source = 'From downloads';
  if (totals.paidPlugins) source = `${totals.paidPlugins} paid plugin${totals.paidPlugins === 1 ? '' : 's'}`;
  let comparison = 'Not enough history to compare yet';
  if (totals.previousDownloads === 0) comparison = totals.recentDownloads ? 'New activity this period' : 'No downloads yet';
  const comparable = totals.previousDownloads > 0;
  const items = {
    month: {
      title: 'This month',
      icon: 'attach_money',
      value: thisMonth.amount || 0,
      currency: true,
      text: held ? '—' : undefined,
      note: held ? `Under review · ${month}` : `${thisMonth.estimated ? 'Estimated · ' : ''}${month}`,
      href: `/earnings?user=${user.id}`,
    },
    lifetime: {
      title: 'Lifetime earnings',
      icon: 'account_balance',
      value: totals.lifetimeEarnings || 0,
      currency: true,
      text: heldTotal ? '—' : undefined,
      note: heldTotal ? 'Earnings under review' : source,
    },
    recent: {
      title: `Downloads, ${range} days`,
      icon: 'download',
      value: totals.recentDownloads,
      trend: comparable ? { count: totals.recentDownloads, previous: totals.previousDownloads } : undefined,
      note: comparable ? undefined : comparison,
    },
    total: {
      title: 'Total downloads',
      icon: 'extension',
      value: totals.downloads,
      note: `Across ${totals.plugins} plugin${totals.plugins === 1 ? '' : 's'}`,
    },
  };
  return Object.entries(items).map(([id, props]) => ({ id, node: <Card {...props} /> }));
}

function TopPlugins({ plugins, range }) {
  const top = plugins.slice(0, TOP_PLUGINS_LIMIT);
  const most = Math.max(...top.map(({ recent }) => recent), 1);
  return (
    <Panel
      title='Top plugins'
      controls={
        <a className='panel-more' href={`${location.pathname}?tab=plugins`} data-open-tab='plugins'>
          Manage all
        </a>
      }
    >
      <ul className='bar-list'>
        {top.map(({ id, name, price, status, votesUp, votesDown, downloads, recent }) => {
          const votes = votesUp + votesDown;
          const [label, tone] = STATUS_LABELS[status] || [];
          return (
            <li>
              <img {...pluginIcon(id, 24)} alt='' width='24' height='24' loading='lazy' />
              <span className='bar-list-name'>
                <a href={`/plugin/${id}`}>{name}</a> {price > 0 && <Badge text='Paid' tone='info' />} {label && <Badge text={label} tone={tone} />}
              </span>
              <span className='bar-list-value' title={`Downloads in the last ${range} days`}>
                {formatExactNumber(recent)}
              </span>
              <span className='share' aria-hidden='true'>
                {recent > 0 && <span style={{ width: `${(recent / most) * 100}%` }} />}
              </span>
              <small className='bar-list-note'>
                {formatExactNumber(downloads)} total · {votes ? `${Math.round((votesUp / votes) * 100)}% positive` : 'Unrated'}
              </small>
            </li>
          );
        })}
        {!top.length && <li className='empty-cell'>No plugins yet</li>}
      </ul>
    </Panel>
  );
}

function payout(unpaid, reviewRequired) {
  if (!unpaid) {
    const text = reviewRequired ? 'Earnings under review. Unpaid balance is unavailable.' : 'Unpaid balance unavailable.';
    return [<Notice text={text} />];
  }

  const threshold = Number(unpaid.threshold) || 0;
  const earnings = Number(unpaid.earnings) || 0;
  const progress = threshold ? Math.min(100, (earnings / threshold) * 100) : 0;
  const from = moment(unpaid.from);
  const to = moment(unpaid.to);
  const period = from.isValid() && to.isValid() ? `${from.format('MMM YYYY')} – ${to.format('MMM YYYY')}` : undefined;

  return [
    <Facts items={[{ name: 'Unpaid balance', value: formatExactNumber(earnings, { currency: true }), note: period }]} />,
    <div
      className='progress'
      role='progressbar'
      aria-label='Progress to payout threshold'
      attr-aria-valuemin='0'
      attr-aria-valuemax='100'
      attr-aria-valuenow={String(Math.round(progress))}
    >
      <span style={{ width: `${progress}%` }} />
    </div>,
    <p className='panel-note'>
      {progress >= 100
        ? 'Threshold reached; eligible payouts are initiated on the 16th'
        : `${Math.round(progress)}% of ${formatExactNumber(threshold, { currency: true })} threshold`}
    </p>,
  ];
}

/** Estimated months in a darker color, and no bar for months under review. */
function earningsConfig(monthly) {
  const rows = monthly.map(({ year, month, amount }) => ({ month: `${year}-${String(month + 1).padStart(2, '0')}`, amount }));
  const config = monthlyAmountsConfig(rows, [{ key: 'amount', label: 'Earnings', color: EARNINGS_COLOR }]);
  config.data.datasets[0].backgroundColor = ({ dataIndex }) => (monthly[dataIndex]?.estimated ? themeColor(ESTIMATED) : EARNINGS_COLOR);
  config.options.plugins.tooltip.callbacks.label = ({ dataIndex, raw }) => {
    const { reviewRequired, estimated, paid } = monthly[dataIndex];
    if (reviewRequired) return 'Earnings under review';
    if (raw == null) return 'Earnings unavailable';
    let note = paid ? ' · paid' : '';
    if (estimated) note = ' (estimated)';
    return `${formatExactNumber(raw, { currency: true })}${note}`;
  };
  return config;
}
