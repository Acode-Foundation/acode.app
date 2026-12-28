import createRefreshButton from 'components/refreshButton';
import { Badge, Facts, Panel } from 'components/ui';
import createBoard, { barList } from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig } from 'components/ui/charts';
import { emptyState } from 'components/ui/empty';
import { BOARDS } from 'components/ui/skeleton';
import { formatBytes, formatDuration } from './trafficFormat';

/** Storage and health of settings sync, from server/lib/adminSync.js. */
export default function Sync({ signal }) {
  const board = createBoard({ signal, skeleton: BOARDS.sync });
  const { root } = board;
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh settings sync', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'An account syncs once its app has saved a copy of its settings. Checks are apps that asked for newer settings, usually when they start. Requests are counted without accounts, and days are in UTC.',
    'Uptime is that of the whole server. It counts every full minute in which the server was not running, also during a deploy, but it does not notice if only the network or the proxy in front of it fails. History is kept for a month.',
    'Refused requests are often normal, such as when another device was faster or a sign-in expired. Server errors are not. The Traffic tab has examples of each.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/insights/sync', { signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (signal.aborted) return false;
      board.update(createItems(data));
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load settings sync', error);
      if (!ready) board.showError('Failed to load settings sync. Refresh to try again.');
      return false;
    }
  }
}

function createItems({ accounts, storage, largest, health, system }) {
  const items = [
    ...createCards({ accounts, storage, health, system }),
    ...(health
      ? [dailyChart(health.daily, 'saves', 'Settings saved per day'), dailyChart(health.daily, 'checks', 'Checks for new settings per day')]
      : []),
    { id: 'storage', node: <StorageFacts accounts={accounts} storage={storage} /> },
    {
      id: 'largest',
      node: barList({
        title: 'Largest accounts',
        text: 'Space of their settings with all earlier versions',
        rows: largest.map(({ id, name, bytes, versions }) => ({
          name,
          href: `/profile/${id}`,
          value: bytes,
          text: formatBytes(bytes),
          note: `${versions.toLocaleString()} earlier`,
        })),
      }),
    },
  ];
  if (health)
    items.push({ id: 'problems', node: <Problems rows={health.problems} /> }, { id: 'downtime', node: <Downtime uptime={health.uptime} /> });
  return items;
}

function createCards({ accounts, storage, health, system }) {
  const { pro, syncing, changed } = accounts;
  const { disk, database } = system;
  const lastDay = health?.lastDay;
  const uptime = health?.uptime;
  const unknown = 'Traffic history unavailable';
  return [
    {
      id: 'accounts',
      node: <Card title='Accounts syncing' value={syncing} icon='person' note={`${percent(syncing, pro)} of ${pro.toLocaleString()} Pro accounts`} />,
    },
    {
      id: 'changed',
      node: (
        <Card
          title='Accounts with changes'
          value={changed.week}
          icon='published_with_changes'
          note={`Last 7 days, ${changed.day.toLocaleString()} in 24 hours`}
        />
      ),
    },
    {
      id: 'used',
      node: (
        <Card
          title='Space used by sync'
          value={0}
          text={formatBytes(storage.used)}
          icon='save'
          note={database ? `${percent(storage.used, database)} of the database` : ''}
        />
      ),
    },
    {
      id: 'disk',
      node: (
        <Card
          title='Free disk space'
          value={0}
          text={disk ? formatBytes(disk.free) : '—'}
          icon='dashboard'
          note={disk ? `Of ${formatBytes(disk.total)}, whole server` : ''}
          tone={disk ? diskTone(disk) : undefined}
        />
      ),
    },
    {
      id: 'errors',
      node: (
        <Card
          title='Sync server errors'
          value={lastDay?.errors ?? 0}
          text={lastDay ? undefined : '—'}
          icon='warning'
          note={lastDay ? `Of ${lastDay.requests.toLocaleString()} requests in 24 hours` : unknown}
          tone={lastDay?.errors ? 'bad' : undefined}
        />
      ),
    },
    {
      id: 'uptime',
      node: (
        <Card
          title='Server uptime'
          value={0}
          text={uptime?.since ? uptimeText(uptime.share) : '—'}
          icon='access_time'
          note={uptime ? periodText(uptime) : unknown}
        />
      ),
    },
  ];
}

function dailyChart(daily, key, title) {
  return {
    id: `${key}-daily`,
    wide: true,
    chart: {
      title,
      text: 'Last 30 days, without failed requests',
      size: 'small',
      config: () =>
        dailyCountConfig(
          daily.map((row) => ({ day: row.day, count: row[key] })),
          title,
        ),
    },
  };
}

function StorageFacts({ accounts, storage }) {
  const { copies, versions, nearLimit, limits } = storage;
  const stored = copies.bytes + versions.bytes;
  const most = accounts.pro * limits.copy * (limits.versions + 1);
  return (
    <Panel title='Synced settings' text='Compressed size, now'>
      <Facts
        items={[
          { name: 'Current settings', value: `${formatBytes(copies.bytes)} in ${count(copies.count, 'copy', 'copies')}` },
          { name: 'Earlier versions', value: `${formatBytes(versions.bytes)} in ${count(versions.count, 'version')}` },
          { name: 'Average per account', value: copies.count ? formatBytes(stored / copies.count) : '—', hint: 'With all earlier versions' },
          {
            name: 'Largest copy',
            value: copies.count ? `${formatBytes(copies.largest)} (${percent(copies.largest, limits.copy)} of the limit)` : '—',
            hint: `One copy can take up to ${formatBytes(limits.copy)}`,
          },
          {
            name: 'Close to the limit',
            value: count(nearLimit, 'account'),
            tone: nearLimit ? 'warning' : undefined,
            hint: 'Over 80% of the limit. Larger settings are refused',
          },
          {
            name: 'Most it can take',
            value: formatBytes(most),
            hint: `If all Pro accounts filled their settings and ${limits.versions} earlier versions up to the limit`,
          },
          { name: 'Kept without Pro', value: count(accounts.withoutPro, 'account'), hint: 'They no longer sync, but their settings are kept' },
          { name: 'Deleted their copy', value: count(accounts.deleted, 'account') },
        ]}
      />
    </Panel>
  );
}

function Problems({ rows }) {
  const about = { title: 'Failed sync requests', text: 'By reason, last 30 days', tab: 'traffic' };
  if (!rows.length) {
    return (
      <Panel {...about}>
        {emptyState({ icon: 'check_circle', title: 'No failed requests', text: 'Refused requests and server errors of settings sync appear here.' })}
      </Panel>
    );
  }
  return barList({
    ...about,
    rows: rows.map(({ status, reason, day, month }) => ({
      name: (
        <span title={reason}>
          <Badge text={status} tone={status >= 500 ? 'bad' : 'warning'} /> {reason}
        </span>
      ),
      value: month,
      text: month.toLocaleString(),
      note: `${day.toLocaleString()} in 24 hours`,
    })),
  });
}

function Downtime({ uptime }) {
  const { outages, count: total, down } = uptime;
  return (
    <Panel title='Server downtime' text={periodText(uptime)}>
      {outages.length ? (
        <Facts items={outages.map(({ start, duration }) => ({ name: new Date(start).toLocaleString(), value: formatDuration(duration) }))} />
      ) : (
        emptyState({
          icon: 'check_circle',
          title: 'No downtime',
          text: 'Times when the server was not running appear here, also restarts of a minute or more.',
        })
      )}
      {total > outages.length && <p className='panel-note'>{`The latest ${outages.length} of ${total}, ${formatDuration(down)} in total`}</p>}
    </Panel>
  );
}

/** The history starts with the first request that was counted, which can be less than 30 days ago. */
function periodText({ since, count: total, down }) {
  if (!since) return 'Nothing recorded yet';
  const days = Math.max(1, Math.round((Date.now() - since) / 86400000));
  return `${total ? `Down ${count(total, 'time')}, ${formatDuration(down)}` : 'No downtime'} in ${count(days, 'day')}`;
}

/** Rounded down, so that it only says 100% without any downtime. */
function uptimeText(share) {
  return `${(Math.floor(share * 10000) / 100).toLocaleString()}%`;
}

function diskTone({ free, total }) {
  if (free < total * 0.05) return 'bad';
  return free < total * 0.15 ? 'warning' : undefined;
}

function percent(part, whole) {
  const share = whole ? (part / whole) * 100 : 0;
  if (share > 0 && share < 0.1) return '<0.1%';
  return `${share.toLocaleString(undefined, { maximumFractionDigits: share < 10 ? 1 : 0 })}%`;
}

function count(number, one, many = `${one}s`) {
  return `${number.toLocaleString()} ${number === 1 ? one : many}`;
}
