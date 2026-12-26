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
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh subscriptions', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Last 30 days, in UTC. Purchases started on the website are not included.',
    'Taps and purchases are credited to the place where the person first saw the page in the 7 days before. That does not prove the page caused the purchase.',
  ];
  watchLive({ topic: 'subscriptions', isActive: () => ready && root.isConnected, onData: render, signal });
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/pro-events', { signal });
      if (!res.ok) throw new Error('Failed to load subscriptions');
      const stats = await res.json();
      if (signal.aborted) return false;
      render(stats);
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load subscriptions', error);
      if (!ready) board.showError('Failed to load subscriptions. Refresh to try again.');
      return false;
    }
  }

  function render({ total, recent, daily, sources, platforms }) {
    board.update([
      ...STEPS.map(({ key, title, icon }) => ({
        id: key,
        node: <Card title={title} value={recent[key]} icon={icon} note={`${total[key].toLocaleString()} all time`} />,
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
