import { Badge, Button, Disclosure, Notice, Panel } from 'components/ui';
import Segments from 'components/ui/segments';
import { since } from 'lib/relativeTime';
import { formatDuration } from './trafficFormat';

const KINDS = [
  ['all', 'All'],
  ['server', 'Server errors'],
  ['refused', 'Refused'],
];
const PERIODS = { live: 'last hour', '1h': 'last hour', '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };
/** The numbers of the tab may change every few seconds, but nobody reads a list that fast. */
const UPDATE_INTERVAL = 30000;
const ROWS = 15;

/**
 * Which requests failed and why, equal ones together. Each can be opened to see the latest of them.
 * @param {object} props
 * @param {AbortSignal} props.signal
 * @returns {HTMLElement & { load: (range: string, now?: boolean) => void }} `load` skips calls that come too soon,
 * unless `now` is set or the range changed
 */
export default function FailedRequests({ signal }) {
  let kind = 'all';
  let range;
  let data;
  let shown = '';
  let loadedAt = 0;
  let controller;
  let showAll = false;
  const open = new Set();
  const list = <div className='failure-list' />;
  const text = <small />;
  const message = <Notice role='alert' hidden={true} text='Could not load the failed requests. Refresh to try again.' />;
  const filter = <Segments label='Kind of failure' options={KINDS} value={kind} onChange={setKind} />;
  const root = (
    <Panel title='Failed requests' controls={text} className='failures'>
      {filter}
      {message}
      {list}
    </Panel>
  );
  root.load = load;
  signal.addEventListener('abort', () => controller?.abort(), { once: true });
  return root;

  function setKind(id) {
    kind = id;
    showAll = false;
    load(range, true);
  }

  async function load(nextRange, now = false) {
    if (!now && nextRange === range && Date.now() - loadedAt < UPDATE_INTERVAL) return;
    if (nextRange !== range) showAll = false;
    range = nextRange;
    loadedAt = Date.now();
    controller?.abort();
    controller = new AbortController();
    const { signal: requestSignal } = controller;
    try {
      const res = await fetch(`/api/admin/failed-requests?${new URLSearchParams({ range, kind })}`, { signal: requestSignal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const result = await res.json();
      if (requestSignal.aborted) return;
      data = result;
      message.hidden = true;
      render();
    } catch (error) {
      if (requestSignal.aborted) return;
      console.error('Failed to load failed requests', error);
      message.hidden = false;
    }
  }

  function render() {
    const { failures, more } = data;
    text.textContent = PERIODS[range];
    for (const node of list.querySelectorAll('[data-last-at]')) {
      const time = ago(Number(node.dataset.lastAt));
      if (node.textContent !== time) node.textContent = time;
    }
    // Replacing the list would close a text selection, so it is only done when something changed.
    const next = JSON.stringify([data, showAll, range, kind]);
    if (next === shown) return;
    shown = next;
    const focused = list.contains(document.activeElement) ? document.activeElement.closest('[data-failure]')?.dataset.failure : null;
    const rows = showAll ? failures : failures.slice(0, ROWS);
    list.replaceChildren(...rows.map(createRow));
    if (!rows.length) list.append(<p className='empty-cell'>No failed requests in this period</p>);
    if (failures.length > ROWS) {
      list.append(
        <Button
          label={showAll ? 'Show fewer' : `Show all ${failures.length}${more ? '+' : ''}`}
          small={true}
          onclick={() => {
            showAll = !showAll;
            render();
          }}
        />,
      );
    }
    if (focused)
      [...list.querySelectorAll('[data-failure]')]
        .find(({ dataset }) => dataset.failure === focused)
        ?.firstElementChild.focus({ preventScroll: true });
  }

  function createRow({ status, route, reason, count, lastAt, examples }) {
    const id = `${status} ${route} ${reason}`;
    const row = (
      <Disclosure
        summary={
          <span className='failure'>
            <Badge text={status} tone={status >= 500 ? 'bad' : 'warning'} />
            <span className='failure-text'>
              <strong>{reason}</strong>
              <span>{requestName(route, examples)}</span>
            </span>
            <span className='failure-count'>
              <strong>{`${count.toLocaleString()}×`}</strong>
              <span data-last-at={String(lastAt)}>{ago(lastAt)}</span>
            </span>
          </span>
        }
        data-failure={id}
        open={open.has(id)}
        ontoggle={() => {
          if (row.open) open.add(id);
          else open.delete(id);
        }}
      >
        <ul className='failure-examples'>
          {examples.map(({ time, method, path, client, country, duration, detail }) => (
            <li>
              <code>{`${method} ${path}`}</code>
              <span>{[new Date(time).toLocaleString(), client, country, formatDuration(duration)].filter(Boolean).join(' · ')}</span>
              {detail && <code className='failure-detail'>{detail}</code>}
            </li>
          ))}
        </ul>
      </Disclosure>
    );
    return row;
  }
}

/** Some routes are only a group, such as everything refused before it reached an endpoint. A path says more. */
function requestName(route, examples) {
  const names = new Set(examples.map(({ method, path }) => `${method} ${path}`));
  return names.size === 1 && !/^[A-Z]+ \//.test(route) ? [...names][0] : route;
}

function ago(time) {
  return since(new Date(time).toISOString().slice(0, 19).replace('T', ' '));
}
