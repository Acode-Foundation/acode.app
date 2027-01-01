import './health.scss';
import createRefreshButton from 'components/refreshButton';
import { Facts, Meter, Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { emptyState } from 'components/ui/empty';
import { BOARDS } from 'components/ui/skeleton';
import { formatBytes, formatDuration } from './trafficFormat';

const STATES = {
  bad: { text: 'Problem', icon: 'report', title: 'Needs attention' },
  warning: { text: 'Warning', icon: 'warning', title: 'Has warnings' },
  good: { text: 'Good', icon: 'check_circle', title: 'All is well' },
};
const ORDER = Object.keys(STATES);
const UNKNOWN = 'Traffic history unavailable';
/** A number that a worker did not save. */
const NONE = '—';
/** Bytes at which the memory bar of a worker is full, unless one uses more. */
const MEMORY_SCALE = 512 * 1024 ** 2;
/** ms that a worker was busy with one piece of work, from which visitors notice it. */
const SLOW_LOOP = 200;

/** Whether the server is well, and all about it, from server/lib/adminHealth.js. It only shows: nothing here changes anything. */
export default function Health({ signal }) {
  const board = createBoard({ signal, skeleton: BOARDS.health });
  const { root } = board;
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh server health', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'The site runs as several workers, and one of them answers each request. Every worker saves its own numbers every 5 seconds, so those of all of them are shown, a few seconds old. One that saved nothing for 16 seconds has stopped and is left out.',
    'Checks are made when the tab loads. Server errors are requests that failed because of the server, error lines are what the server logged as broken. The Traffic, Logs and Cron jobs tabs have the details.',
    'Uptime counts every full minute in which the server was not running, also during a deploy, but it does not notice if only the network or the proxy in front of it fails. History is kept for a month.',
    'The disk is that of the whole server, which other sites share. Memory and load are those of the machine, at the moment of the request.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/insights/health', { signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (signal.aborted) return false;
      board.update(createItems(data));
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load server health', error);
      if (!ready) board.showError('Failed to load server health. Refresh to try again.');
      return false;
    }
  }
}

function createItems(data) {
  const { checks, server, databases, uptime } = data;
  const items = [
    ...createCards(data),
    { id: 'checks', wide: true, node: <Checks checks={checks} /> },
    { id: 'usage', node: <Usage data={data} /> },
    { id: 'server', node: <ServerFacts server={server} app={data.app} /> },
    { id: 'databases', node: <DatabaseFacts databases={databases} /> },
  ];
  if (uptime) items.push({ id: 'downtime', node: <Downtime uptime={uptime} /> });
  // Last and alone, so it gets the whole width and only the height of its rows: beside the checks it was stretched to theirs.
  items.push({ id: 'workers', wide: true, node: <Workers workers={data.workers} /> });
  return items;
}

function createCards({ status, checks, server, disk, requests, uptime }) {
  const { memory, load, cores } = server;
  const state = STATES[status.status];
  return [
    {
      id: 'status',
      node: (
        <Card
          title='Server status'
          value={0}
          text={state.title}
          icon={state.icon}
          note={`${status.good.toLocaleString()} of ${count(status.total, 'check')} pass, now`}
          tone={status.status}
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
          note={uptime ? periodText(uptime) : UNKNOWN}
        />
      ),
    },
    {
      id: 'memory',
      node: (
        <Card
          title='Memory used'
          value={0}
          text={percent(memory.used, memory.total)}
          icon='dashboard'
          note={`${formatBytes(memory.used)} of ${formatBytes(memory.total)}, whole server, now`}
          tone={toneOf(checks, 'memory')}
        />
      ),
    },
    {
      id: 'load',
      node: (
        <Card
          title='Server load'
          value={0}
          text={load[1].toFixed(2)}
          icon='trending_up'
          note={`Average of 5 minutes, on ${count(cores, 'core')}`}
          tone={toneOf(checks, 'load')}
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
          icon='save'
          note={disk ? `Of ${formatBytes(disk.total)}, whole server` : 'Size of the disk unknown'}
          tone={toneOf(checks, 'disk')}
        />
      ),
    },
    {
      id: 'errors',
      node: (
        <Card
          title='Server errors'
          value={requests?.serverErrors ?? 0}
          text={requests ? undefined : '—'}
          icon='warning'
          note={requests ? `Of ${count(requests.total, 'request')} in 24 hours` : UNKNOWN}
          tone={requests ? toneOf(checks, 'server-errors') : undefined}
          tab='traffic'
        />
      ),
    },
  ];
}

/** Every check with its state, problems first. */
function Checks({ checks }) {
  const sorted = [...checks].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  const open = checks.filter(({ status }) => status !== 'good').length;
  return (
    <Panel
      title='Checks'
      text={open ? `${count(open, 'check')} of ${checks.length} need a look, now` : `All ${count(checks.length, 'check')} pass, now`}
    >
      <ul className='health-checks'>
        {sorted.map((check) => (
          <Check check={check} />
        ))}
      </ul>
    </Panel>
  );
}

/** One line per check: its state as an icon, its name and what was found. */
function Check({ check: { name, status, text } }) {
  const state = STATES[status] || STATES.warning;
  const tone = STATES[status] ? status : 'warning';
  return (
    <li data-tone={tone}>
      <i className={`icon ${state.icon}`} role='img' aria-label={state.text} />
      <strong>{name}</strong>
      <span>{text}</span>
    </li>
  );
}

/** How full the memory and the disk are. */
function Usage({ data }) {
  const { server, disk, checks } = data;
  const { memory } = server;
  const memoryText = `${formatBytes(memory.used)} of ${formatBytes(memory.total)}`;
  const diskText = disk ? `${formatBytes(disk.used)} of ${formatBytes(disk.total)}` : 'Unknown';
  return (
    <Panel title='Memory and disk space' text='Used of the whole server, now'>
      <Facts items={[{ name: 'Memory used', value: memoryText, note: `${formatBytes(memory.free)} free` }]} />
      <Meter value={memory.used} max={memory.total} label='Memory used' text={memoryText} tone={toneOf(checks, 'memory')} />
      <Facts
        items={[{ name: 'Disk space used', value: diskText, note: disk ? `${formatBytes(disk.free)} free` : 'The disk could not be measured' }]}
      />
      {disk && <Meter value={disk.used} max={disk.total} label='Disk space used' text={diskText} tone={toneOf(checks, 'disk')} />}
    </Panel>
  );
}

function ServerFacts({ server, app }) {
  const { platform, release, arch, cpu, cores, load, uptime, timeZone, time, workers } = server;
  return (
    <Panel title='Server' text='The machine and the programs that all workers share, now'>
      <Facts
        rows={true}
        items={[
          { name: 'System', value: `${platform} ${release}` },
          { name: 'Architecture', value: arch },
          { name: 'Processor', value: cpu || 'Unknown', note: count(cores, 'core') },
          { name: 'Load average', value: load.map((value) => value.toFixed(2)).join(' · '), note: 'Last 1, 5 and 15 minutes' },
          { name: 'Running for', value: formatDuration(uptime), note: 'Since the machine started' },
          {
            name: 'Workers running',
            value: workers === null ? 'Unknown' : workers.toLocaleString(),
            hint: 'Workers that saved their state within 16 seconds',
          },
          { name: 'Time zone', value: timeZone },
          { name: 'Time of the server', value: serverTime(time, timeZone) },
          { name: 'Node.js', value: app.node },
          { name: 'Environment', value: app.environment },
          { name: 'Version of the app', value: app.version ?? 'Unknown' },
        ]}
      />
    </Panel>
  );
}

/** Every worker that runs, with what it saved about itself a few seconds ago. */
function Workers({ workers }) {
  if (!workers?.length) {
    return (
      <Panel title='Workers' text='The processes that answer the requests, now'>
        {emptyState({
          icon: 'settings',
          title: workers ? 'No worker has reported yet' : 'Workers unknown',
          text: workers
            ? 'Every worker saves its state a few seconds after its start.'
            : 'They report to the traffic history, which could not be read.',
        })}
      </Panel>
    );
  }
  // One scale for all of them, so that the worker that stands out is seen at a glance.
  const largest = Math.max(MEMORY_SCALE, ...workers.map(({ memory }) => memory ?? 0));
  return (
    <Panel title='Workers' text={`${count(workers.length, 'worker')} running, each with its own numbers of the last seconds`}>
      <ul className='health-workers'>
        {workers.map((worker) => (
          <Worker worker={worker} largest={largest} />
        ))}
      </ul>
    </Panel>
  );
}

/** One row: who it is, a bar for its memory, and its longest pause. What a worker did not save is left out. */
function Worker({ worker, largest }) {
  const { number, pid, current, uptime, memory, heapUsed, openRequests, longestPause } = worker;
  // `== null`: a worker of another version, such as during a deploy, may answer without a field.
  // Its process is its name. The number that pm2 gave it, which starts at 0, is only in the hint.
  const id = pid == null ? NONE : `#${pid}`;
  // Short, in the same line: how long it runs and its open requests. The words are in the hint.
  const about = [uptime != null && formatDuration(uptime), openRequests != null && `${openRequests.toLocaleString()} open`]
    .filter(Boolean)
    .join(' · ');
  const hint = [
    number != null && `Worker ${number}`,
    pid != null && `process ${pid}`,
    current && 'answered this request',
    uptime != null && `running for ${formatDuration(uptime)}`,
    openRequests != null && count(openRequests, 'open request'),
  ]
    .filter(Boolean)
    .join(', ');
  const who = <div className='health-worker-name' />;
  if (hint) who.title = hint;
  if (current) who.dataset.current = 'true';
  who.append(...[<strong>{id}</strong>, about && <span>{about}</span>].filter(Boolean));
  // Only a pause that visitors notice stands out.
  const slow = longestPause >= SLOW_LOOP;
  return (
    <li>
      {who}
      <Bar
        name='Memory'
        hint='All that its process uses. The darker part is the heap of its scripts. The bar is full at 512 MB, or at the largest worker'
        value={memory}
        max={largest}
        text={memory == null ? '' : formatBytes(memory)}
        part={heapUsed}
        partText={heapUsed == null ? '' : `Heap ${formatBytes(heapUsed)}`}
      />
      <Bar
        name='Longest pause'
        hint='How long other requests had to wait for its slowest piece of work, in the 5 seconds before it saved. Visitors notice it from 200 ms'
        text={longestPause == null ? '' : `${Math.round(longestPause).toLocaleString()} ms`}
        tone={slow ? 'warning' : undefined}
      />
    </li>
  );
}

/**
 * A number of a worker with its name, and as a bar if it has a `max`. A `part` of the value, such as the heap of the
 * memory, is the darker start of the bar and is named before the value.
 */
function Bar({ name, hint, value, max, text, tone, part, partText }) {
  const shown = text || NONE;
  const bar = <div className='health-worker-bar' title={hint} />;
  if (tone) bar.dataset.tone = tone;
  bar.append(
    <span>{name}</span>,
    <div className='health-worker-value'>{[partText && <small>{partText}</small>, <strong>{shown}</strong>].filter(Boolean)}</div>,
  );
  if (max == null) {
    bar.classList.add('health-worker-number');
    return bar;
  }
  const meter = <Meter value={value ?? 0} max={max} label={name} text={[shown, partText].filter(Boolean).join(', ')} />;
  if (part != null) {
    const inner = <span className='health-worker-part' />;
    inner.style.width = `${Math.min(1, Math.max(0, part / max)) * 100}%`;
    meter.append(inner);
  }
  bar.append(meter);
  return bar;
}

function DatabaseFacts({ databases }) {
  const { main, traffic, logs } = databases;
  const free = main.pageSize === null ? null : main.freePages * main.pageSize;
  return (
    <Panel title='Databases' text='Size of the files, now'>
      <Facts
        rows={true}
        items={[
          file('Database size', main),
          file('Traffic history size', traffic),
          file('Log size', logs),
          { name: 'Database version', value: main.schema ?? 'Unknown', hint: 'The latest migration that was applied' },
          {
            name: 'Database sync',
            value: syncText(main.synchronous),
            tone: main.synchronous === false ? 'warning' : undefined,
            hint: 'Whether every commit is synced to disk',
          },
          {
            name: 'Free space in the database',
            value: free === null ? 'Unknown' : formatBytes(free),
            note: free === null ? undefined : `Of ${count(main.pages, 'page')} with ${formatBytes(main.pageSize)}`,
            hint: 'Pages that are empty and will be used again',
          },
        ]}
      />
    </Panel>
  );
}

/** The size of a database with its mode. The latest rows are in its write-ahead log, a file of its own. */
function file(name, { size, wal, journal }) {
  const mode = journal ? `${journal.toUpperCase()} mode` : 'Mode unknown';
  return {
    name,
    value: size === null ? 'Unknown' : formatBytes(size),
    note: wal ? `${mode}, ${formatBytes(wal)} more in its log` : mode,
    tone: journal && journal !== 'wal' ? 'warning' : undefined,
  };
}

function syncText(full) {
  if (full === null) return 'Unknown';
  return full ? 'Full' : 'Not full';
}

/** The tone of a card is that of its check. Good has none, because only problems stand out. */
function toneOf(checks, id) {
  const status = checks.find((check) => check.id === id)?.status;
  return status === 'good' ? undefined : status;
}

/** In the time zone of the server, which can be another one than that of the browser. */
function serverTime(time, timeZone) {
  try {
    return new Date(time).toLocaleString(undefined, { timeZone });
  } catch {
    return new Date(time).toLocaleString();
  }
}

function percent(part, whole) {
  return `${whole ? Math.round((part / whole) * 100) : 0}%`;
}

function count(number, one) {
  return `${number.toLocaleString()} ${number === 1 ? one : `${one}s`}`;
}

function Downtime({ uptime }) {
  const { outages, count: total, down } = uptime;
  return (
    <Panel title='Server downtime' text={periodText(uptime)}>
      {outages.length ? (
        <Facts rows={true} items={outages.map(({ start, duration }) => ({ name: outageTime(start), value: formatDuration(duration) }))} />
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

/** Short, because the year of an outage of the last month is known. */
function outageTime(start) {
  return new Date(start).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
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
