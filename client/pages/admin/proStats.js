import createRefreshButton from 'components/refreshButton';
import { Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig } from 'components/ui/charts';
import { BOARDS } from 'components/ui/skeleton';
import watchLive from './live';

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
  const board = createBoard({ signal, layout: { wideMin: 260, wideMax: 3, panelMin: 460 }, skeleton: BOARDS.subscriptions });
  const { root } = board;
  let accounts;
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh Pro users', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Pro users are accounts on this website that have Pro. Most people buy it in the app and never link it to an account, so the Revenue tab has many more sales.',
    'Page views, taps and purchases are from the app, of the last 30 days, in UTC. Purchases started on the website are not included.',
    'Taps and purchases are credited to the place where the person first saw the page in the 7 days before. That does not prove the page caused the purchase.',
  ];
  watchLive({ topic: 'subscriptions', isActive: () => ready && root.isConnected, onData: render, signal });
  refresh.run(false);
  return root;

  async function load() {
    try {
      const [users, stats] = await Promise.all(
        ['/api/admin/insights/proUsers', '/api/admin/pro-events'].map(async (url) => {
          const res = await fetch(url, { signal });
          if (!res.ok) throw new Error(`Failed to load the Pro users (${res.status})`);
          return res.json();
        }),
      );
      if (signal.aborted) return false;
      accounts = users;
      render(stats);
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load the Pro users', error);
      if (!ready) board.showError('Failed to load the Pro users. Refresh to try again.');
      return false;
    }
  }

  function render({ total, recent, daily, sources, platforms }) {
    const { total: all, website, google, apple } = accounts;
    board.update([
      { id: 'users', node: <Card title='Pro users' value={all} icon='star' note='Accounts with Pro' /> },
      { id: 'website', node: <Card title='Bought on the website' value={website} icon='earth' note='Of all Pro users' /> },
      { id: 'google', node: <Card title='Linked from Google Play' value={google} icon='googleplay' tab='proLinks' note='Of all Pro users' /> },
      { id: 'apple', node: <Card title='Linked from App Store' value={apple} icon='apple' tab='proLinks' note='Of all Pro users' /> },
      ...STEPS.map(({ key, title, icon }) => ({
        id: key,
        node: <Card title={title} value={recent[key]} icon={icon} note={`Last 30 days, ${total[key].toLocaleString()} all time`} />,
      })),
      ...STEPS.map(({ key, title }) => ({
        id: `${key}-daily`,
        wide: true,
        chart: {
          title: `${title} per day`,
          size: 'small',
          config: () =>
            dailyCountConfig(
              daily.map((row) => ({ day: row.day, count: row[key] })),
              title,
            ),
        },
      })),
      { id: 'sources', node: <Breakdown title='Opened from' heading='Place' rows={sources} /> },
      { id: 'platforms', node: <Breakdown title='Platforms' heading='Platform' rows={platforms} /> },
    ]);
  }
}

function Breakdown({ title, heading, rows }) {
  return (
    <Panel title={title}>
      <div className='table-container'>
        <table className='info stacked-table numbers-table three-numbers'>
          <thead>
            <tr>
              <th>{heading}</th>
              <th>Opened</th>
              <th>Tapped buy</th>
              <th>Bought</th>
            </tr>
          </thead>
          <tbody>
            {!rows.length && (
              <tr>
                <td colSpan='4' className='empty-cell'>
                  Nothing counted yet
                </td>
              </tr>
            )}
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
    </Panel>
  );
}

/** Credited taps and purchases can outnumber the views of a quiet period, where a share means nothing. */
function withShare(count, views) {
  if (!count || count > views) return count.toLocaleString();
  return `${count.toLocaleString()} (${((count / views) * 100).toFixed(1)}%)`;
}
