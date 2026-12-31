import './logs.scss';
import alert from 'components/dialogs/alert';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Badge, Button, Disclosure, Notice, Toolbar } from 'components/ui';
import { emptyState } from 'components/ui/empty';
import Segments from 'components/ui/segments';
import { skeletonPanels } from 'components/ui/skeleton';
import Ref from 'html-tag-js/ref';
import watchLive from './live';
import LiveControls from './liveControls';

const LEVELS = [
  ['', 'All'],
  ['error', 'Errors'],
  ['warn', 'Warnings'],
  ['info', 'Info'],
];
const TONES = { error: 'bad', warn: 'warning', info: 'info' };
const PERIODS = [
  { value: '', label: 'Any time' },
  { value: '1', label: '1 hour' },
  { value: '24', label: '24 hours' },
  { value: '168', label: '7 days' },
];
const HOUR = 3600000;
/** How often lines that are too old for the period are removed, in ms. */
const EXPIRY_CHECK = 60000;
/** How long to wait for more, in ms. */
const TYPING = 400;
/** Live lines come at the top, so the oldest of a long list are dropped. They can be loaded again. */
const MAX_LINES = 1000;

export default function Logs({ signal }) {
  const filter = { level: '', area: '', period: '', until: '', text: '' };
  /** @type {{ id: number, key: string, level: string, area: string, message: string, details: string, stack: string, firstAt: number, lastAt: number, count: number, row?: HTMLElement }[]} */
  let lines = [];
  let more = false;
  /** Up to here everything was looked at, also what the filters leave out. */
  let seen = 0;
  let newest = 0;
  /** Whether the list fits the filters. */
  let loaded = false;
  let limit = MAX_LINES;
  let controller;
  let debounceTimer;
  const areaField = Ref();
  const controls = <LiveControls onResume={load} />;
  const outdated = <Notice role='alert' hidden={true} text='Could not update. New lines may be missing.' />;
  const message = <Notice role='alert' hidden={true} text='Could not load the log. Refresh to try again.' />;
  const list = <div className='log-list' />;
  const older = <Button label='Load older' hidden={true} onclick={loadOlder} />;
  const root = (
    <div className='logs'>
      <Toolbar>
        <Segments label='Level' options={LEVELS} value='' onChange={(level) => setFilter({ level })} />
        {controls}
      </Toolbar>
      <div className='log-filters'>
        <Input
          type='search'
          label='Search'
          placeholder='Message, value or file'
          maxlength={100}
          oninput={({ target }) => setFilter({ text: target.value.trim() }, TYPING)}
        />
        <Input type='select' label='Area' inputRef={areaField} options={[{ value: '', label: 'All areas' }]} onchange={onChange('area')} />
        <Input type='select' label='Period' options={PERIODS} onchange={onChange('period')} />
        <Input type='datetime-local' label='Until' onchange={({ target }) => setFilter({ until: target.value }, TYPING)} />
      </div>
      {message}
      {outdated}
      {list}
      {older}
    </div>
  );

  const refresh = createRefreshButton({ label: 'Refresh logs', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'What the server and its packages print, from all workers. Equal lines of ten minutes are one, with a count. Info is kept for up to 7 days, warnings and errors for up to 30, but less if there are very many.',
    'Emails, IP addresses, tokens and order numbers are removed before a line is saved. Times are in your time zone, but a copied line has UTC, like the files of pm2.',
    'Some things are only on the server, over SSH: messages of pm2 itself (pm2 logs), a server that can’t start, and processes that the system killed, such as without memory (journalctl -k).',
  ];
  watchLive({
    topic: 'logs',
    // Closed tabs stay in memory, so only the one on screen is updated.
    isActive: () => !controls.paused && !filter.until && root.isConnected,
    onData: (data) => {
      outdated.hidden = true;
      newest = data.newest;
      // Lower if the file was deleted and the ids start again. Then what is shown is gone too.
      if (loaded && newest < seen) load();
      else update();
    },
    onError: () => {
      outdated.hidden = !loaded;
    },
    signal,
  });
  // Not with the updates, because there are none while the server has nothing to log.
  const expiryTimer = setInterval(dropExpired, EXPIRY_CHECK);
  signal.addEventListener(
    'abort',
    () => {
      clearInterval(expiryTimer);
      clearTimeout(debounceTimer);
      controller?.abort();
    },
    { once: true },
  );
  describeUpdates();
  refresh.run(false);
  return root;

  function onChange(name) {
    return ({ target }) => setFilter({ [name]: target.value });
  }

  function setFilter(change, delay) {
    Object.assign(filter, change);
    loaded = false;
    outdated.hidden = true;
    // What was asked with the old filters doesn't fit any more.
    controller?.abort();
    older.disabled = true;
    describeUpdates();
    clearTimeout(debounceTimer);
    if (delay) debounceTimer = setTimeout(load, delay);
    else load();
  }

  function describeUpdates() {
    controls.describe(filter.until ? 'Shows the past' : 'Updates every 2 seconds');
  }

  /**
   * Only one request at a time: a new one takes the place of the last.
   * @param {{ before?: number, after?: number }} [part]
   * @returns {Promise<object | null | undefined>} `null` if it failed, and `undefined` if another one takes its place
   */
  async function request(part = {}) {
    controller?.abort();
    controller = new AbortController();
    const { signal: requestSignal } = controller;
    const to = filter.until && new Date(filter.until).getTime();
    const from = filter.period && (to || Date.now()) - filter.period * HOUR;
    const query = Object.entries({ level: filter.level, area: filter.area, text: filter.text, from, to, ...part }).filter(([, value]) => value);
    try {
      const res = await fetch(`/api/admin/logs?${new URLSearchParams(query)}`, { signal: requestSignal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (requestSignal.aborted) return;
      message.hidden = true;
      return data;
    } catch (error) {
      if (requestSignal.aborted) return;
      console.error('Failed to load the log', error);
      message.hidden = false;
      return null;
    } finally {
      if (controller.signal === requestSignal) controller = undefined;
    }
  }

  async function load() {
    if (!lines.length) list.replaceChildren(skeletonPanels());
    older.disabled = true;
    const data = await request();
    if (data === undefined) return null;
    older.disabled = false;
    if (!data) {
      if (loaded) render();
      else {
        // What is shown doesn't fit the filters.
        lines = [];
        older.hidden = true;
        list.replaceChildren();
      }
      return false;
    }
    loaded = true;
    outdated.hidden = true;
    limit = MAX_LINES;
    ({ lines, more, newest: seen } = data);
    for (const area of data.areas) {
      const { el } = areaField;
      if (![...el.options].some(({ value }) => value === area)) el.append(new Option(area, area));
    }
    list.replaceChildren();
    render();
    // Something may have come meanwhile.
    update();
    return true;
  }

  async function loadOlder() {
    older.disabled = true;
    const data = await request({ before: lines.at(-1).id });
    if (data === undefined) return;
    older.disabled = false;
    if (data) {
      const shown = new Set(lines.map(({ key }) => key));
      lines.push(...data.lines.filter(({ key }) => !shown.has(key)));
      more = data.more;
      limit = Math.max(MAX_LINES, lines.length);
      render();
    }
    update();
  }

  /** Adds what is new, after the request that is running. */
  async function update() {
    if (!loaded || controller || newest <= seen) return;
    const announced = newest;
    const data = await request({ after: seen });
    if (!data) return;
    seen = data.newest;
    // Can be lower, if the file was deleted and the ids start again.
    if (newest === announced) newest = seen;
    if (data.more) {
      // Too many to add. The list starts again with the latest.
      lines = [];
      more = true;
    }
    if (data.lines.length) {
      // A line that came again moves to the top.
      const again = new Map(data.lines.map((line) => [line.key, line]));
      for (const { key, row } of lines) if (row?.open && again.has(key)) again.get(key).open = true;
      const all = [...data.lines, ...lines.filter(({ key }) => !again.has(key))];
      more ||= all.length > limit;
      lines = all.slice(0, limit);
      render();
    }
    update();
  }

  function dropExpired() {
    if (!loaded || !filter.period || filter.until || controls.paused) return;
    const start = Date.now() - filter.period * HOUR;
    const recent = lines.filter(({ lastAt }) => lastAt >= start);
    if (recent.length === lines.length) return;
    lines = recent;
    // Older ones can still fit, because workers save their lines a little later than they were logged.
    if (more && !lines.length) load();
    else render();
  }

  /** Changes only the rows that are different, so that a selection or an open line stays. */
  function render() {
    for (const line of lines) line.row ??= createRow(line);
    const rows = new Set(lines.map(({ row }) => row));
    for (const child of [...list.children]) if (!rows.has(child)) child.remove();
    let next = list.firstChild;
    for (const row of rows) {
      if (row === next) next = next.nextSibling;
      else list.insertBefore(row, next);
    }
    if (!lines.length) list.append(emptyState({ icon: 'done_all', title: 'No lines', text: 'Nothing was logged that matches these filters.' }));
    older.hidden = !more || !lines.length;
  }

  function createRow(line) {
    const { level, area, message: text, details, stack, firstAt, lastAt, count, open = false } = line;
    return (
      <Disclosure
        className='log-line'
        open={open}
        summary={
          <span className='log-summary'>
            <time>{formatTime(lastAt)}</time>
            <Badge text={level} tone={TONES[level]} />
            <span className='log-area'>{area}</span>
            <span className='log-text'>
              <strong>{text}</strong>
              {details && <span>{details}</span>}
            </span>
            {count > 1 && <span className='log-count'>{`${count.toLocaleString()}×`}</span>}
          </span>
        }
      >
        <div className='log-more'>
          {count > 1 && <p>{`${count.toLocaleString()} times, from ${formatTime(firstAt)} to ${formatTime(lastAt)}`}</p>}
          {stack && <code>{stack.replace(/^ +/gm, '')}</code>}
          <Button label='Copy' icon='content_copy' small={true} onclick={({ currentTarget }) => copy(currentTarget, line)} />
        </div>
      </Disclosure>
    );
  }
}

function formatTime(time) {
  return new Date(time).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

async function copy(button, { level, area, message, details, stack, lastAt, count }) {
  const time = new Date(lastAt).toISOString().slice(0, 19).replace('T', ' ');
  const line = [`${time} ${level.toUpperCase()} ${area}`, message, details, count > 1 && `(${count} times)`].filter(Boolean).join('  ');
  try {
    await navigator.clipboard.writeText([line, stack].filter(Boolean).join('\n'));
    button.lastChild.textContent = 'Copied';
  } catch {
    alert('ERROR', 'Could not copy the line.');
  }
}
