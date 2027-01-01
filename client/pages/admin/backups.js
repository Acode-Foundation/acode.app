import './backups.scss';
import createRefreshButton from 'components/refreshButton';
import { Badge, Facts, Notice, Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig } from 'components/ui/charts';
import { emptyState } from 'components/ui/empty';
import { BOARDS } from 'components/ui/skeleton';
import { fromNow } from 'lib/relativeTime';
import { formatBytes, formatDuration } from './trafficFormat';

const HOUR = 3600000;
/** Checks are a day apart, so a success that is older than this means that one was missed. */
const OVERDUE = 36 * HOUR;

/** The daily test of the database backup, from server/lib/adminBackups.js. It only shows, and changes nothing. */
export default function Backups({ signal }) {
  const board = createBoard({ signal, skeleton: BOARDS.backups });
  const notices = <div className='panel-list backup-notices' hidden={true} />;
  const root = (
    <div>
      {notices}
      {board.root}
    </div>
  );
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh backups', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Once a day the server writes a row to the database, waits a minute, restores the copy from the bucket into a temporary file and looks for that row. A check that passes proves that a restore works and that the copy is current.',
    'Litestream, which sends the database to the bucket, is a program of its own that this tab cannot see. Only the daily test is shown here, so a backup that stops is noticed at the next check, not at once.',
    'A failed check is emailed to the admin and is in the Logs tab. Results are kept for 90 days, and days are in UTC. How to restore is in docs/backups.md.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/insights/backups', { signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (signal.aborted) return false;
      const texts = createNotices(data);
      notices.replaceChildren(...texts);
      notices.hidden = !texts.length;
      board.update(createItems(data));
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load backups', error);
      if (!ready) board.showError('Failed to load backups. Refresh to try again.');
      return false;
    }
  }
}

function createNotices({ enabled, last }) {
  return [
    !enabled && <Notice text='The backup is not checked on this server. The daily test only runs where BACKUP_CHECK is on, see docs/backups.md.' />,
    last && !last.ok && <Notice tone='bad' role='alert' text={`The last backup check failed: ${last.error || 'no reason was saved'}`} />,
  ].filter(Boolean);
}

function createItems(data) {
  return [
    ...createCards(data),
    dailyChart(data.daily, 'bytes', 'Restored copy size per day', formatBytes),
    dailyChart(data.daily, 'seconds', 'Restore time per day', (seconds) => formatDuration(seconds * 1000)),
    { id: 'layers', node: <Layers /> },
    { id: 'checks', node: <Checks checks={data.checks} totals={data.totals} /> },
  ];
}

function createCards({ enabled, next, running, last, lastSuccess, restored, failures, totals, database }) {
  const status = describe({ enabled, running, last, lastSuccess });
  const live = database.bytes === null ? null : database.bytes + (database.wal || 0);
  return [
    { id: 'status', node: <Card title='Last backup check' value={0} text={status.text} icon={status.icon} note={status.note} tone={status.tone} /> },
    {
      id: 'success',
      node: (
        <Card
          title='Last passed backup check'
          value={0}
          text={lastSuccess ? ago(lastSuccess) : 'Never'}
          icon='done_all'
          note={lastSuccess ? time(lastSuccess) : 'No restore was proven yet'}
        />
      ),
    },
    {
      id: 'size',
      node: (
        <Card
          title='Restored copy size'
          value={0}
          text={restored ? formatBytes(restored.bytes) : '—'}
          icon='save'
          note={live === null ? 'Live database not found' : `Live database ${formatBytes(live)} now`}
        />
      ),
    },
    {
      id: 'duration',
      node: (
        <Card
          title='Restore time'
          value={0}
          text={restored ? formatDuration(restored.seconds * 1000) : '—'}
          icon='access_time'
          note='To restore and verify, last passed check'
        />
      ),
    },
    {
      id: 'failures',
      node: (
        <Card
          title='Failed backup checks in a row'
          value={failures}
          icon='warning'
          note={`${totals.failed.toLocaleString()} of ${count(totals.checks, 'check')} in 90 days`}
          tone={failures ? 'bad' : undefined}
        />
      ),
    },
    {
      id: 'next',
      node: (
        <Card
          title='Next backup check'
          value={0}
          text={next ? ago(next) : 'Not planned'}
          icon='hourglass_empty'
          note={next ? time(next) : 'Checks are off on this server'}
        />
      ),
    },
  ];
}

/** A failure counts first, then what keeps a check from running. */
function describe({ enabled, running, last, lastSuccess }) {
  const checked = running ? 'Running again now' : last && `Checked ${ago(last.at)}`;
  if (last && !last.ok) return { text: 'Failed', tone: 'bad', icon: 'warning', note: checked };
  if (!enabled) return { text: 'Off', tone: 'warning', icon: 'warning', note: 'Checks are off on this server' };
  if (!last) return { text: running ? 'Running' : 'Not run yet', tone: 'warning', icon: 'hourglass_empty', note: 'No check has finished yet' };
  if (Date.now() - lastSuccess > OVERDUE) return { text: 'Overdue', tone: 'warning', icon: 'warning', note: checked };
  return { text: 'Passed', tone: 'good', icon: 'check_circle', note: checked };
}

function dailyChart(daily, key, title, format) {
  return {
    id: `${key}-daily`,
    wide: true,
    chart: {
      title,
      text: 'Last 30 days, only days with a passed check',
      size: 'small',
      config: () =>
        measureConfig(
          daily.map((row) => ({ day: row.day, count: row[key] })),
          title,
          format,
        ),
    },
  };
}

/** A daily chart of a measure, which can't be added up and has no value on days without a passed check. */
function measureConfig(rows, label, format) {
  const { zoom, ...config } = dailyCountConfig(rows, label);
  const { sum, ...rest } = zoom;
  const [dataset] = config.data.datasets;
  // The last day is not a part of a day, as it is for counts.
  Object.assign(dataset, { segment: undefined, spanGaps: true, pointRadius: 2 });
  config.options.scales.y.ticks.callback = (value) => format(value);
  Object.assign(config.options.plugins.tooltip, { filter: ({ raw }) => raw !== null });
  config.options.plugins.tooltip.callbacks.label = ({ raw }) => `${label}: ${format(raw)}`;
  return { ...config, zoom: rest };
}

function Layers() {
  return (
    <Panel title='What is backed up' text='Two layers, see docs/backups.md'>
      <Facts
        items={[
          {
            name: 'Whole server',
            value: 'Backups of the droplet',
            note: 'Hours old at most. Restores everything at once: plugin files, icons, logos and settings',
          },
          {
            name: 'Database',
            value: 'Litestream to a private bucket',
            note: 'Seconds old. Restores accounts, orders, earnings and payouts to any moment of the last 30 days',
          },
          {
            name: 'Traffic history and logs',
            value: 'Only in the droplet backup',
            note: 'A month of statistics, not sent to the bucket',
          },
          {
            name: 'What this tab tests',
            value: 'The database copy, once a day',
            note: 'The backups of the droplet are not tested by the server',
          },
        ]}
      />
    </Panel>
  );
}

function Checks({ checks, totals }) {
  const about = { title: 'Recent backup checks', text: 'Newest first, kept for 90 days' };
  if (!checks.length) {
    return (
      <Panel {...about}>
        {emptyState({ icon: 'save', title: 'No checks yet', text: 'Every daily test of the database backup appears here with its result.' })}
      </Panel>
    );
  }
  return (
    <Panel {...about}>
      <Facts
        items={checks.map(({ at, ok, bytes, seconds, error }) => ({
          name: time(at),
          value: <Badge text={ok ? 'Passed' : 'Failed'} tone={ok ? 'good' : 'bad'} icon={ok ? 'check_circle' : 'warning'} />,
          note: ok ? `${formatBytes(bytes)} restored in ${formatDuration(seconds * 1000)}` : error || 'No reason was saved',
          hint: ok ? undefined : error || undefined,
        }))}
      />
      {totals.checks > checks.length && <p className='panel-note'>{`The latest ${checks.length} of ${count(totals.checks, 'check')}`}</p>}
    </Panel>
  );
}

const ago = (ms) => fromNow(new Date(ms));
const time = (ms) => new Date(ms).toLocaleString();

function count(number, one, many = `${one}s`) {
  return `${number.toLocaleString()} ${number === 1 ? one : many}`;
}
