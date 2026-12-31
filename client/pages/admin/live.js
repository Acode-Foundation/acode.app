/**
 * Live numbers for the admin panel over one shared WebSocket. While it can't connect, for example behind a proxy
 * that doesn't pass sockets on, the same numbers are requested over HTTP instead.
 */

import { trafficInterval } from '../../../shared/trafficIntervals';

const PATH = '/api/admin/live';
const CHECK_INTERVAL = 1000;
const POLL_INTERVALS = { traffic: trafficInterval, promotions: () => 30000, subscriptions: () => 30000, dashboard: () => 60000, logs: () => 5000 };
const MAX_RETRY_DELAY = 30000;
/** The server sends something at least every 30 seconds. A connection can die without the browser noticing, so silence means it is gone. */
const MAX_SILENCE = 75000;
/** A connection can also hang before it opens, for a minute or longer in some browsers. */
const MAX_CONNECT_TIME = 10000;

const watchers = new Set();
let socket = null;
let timer;
let sent = '';
let retryAt = 0;
let failures = 0;
let heardAt = 0;
let startedAt = 0;

/**
 * @param {object} options
 * @param {'traffic' | 'promotions' | 'subscriptions' | 'dashboard' | 'logs'} options.topic
 * @param {() => string | undefined} [options.param] Read again on every check, so it may change
 * @param {() => boolean} options.isActive Whether the numbers are on screen
 * @param {(data: object) => void} options.onData
 * @param {() => void} [options.onError] The numbers could not be updated, so what is shown gets old
 * @param {AbortSignal} options.signal Stops watching
 */
export default function watchLive({ topic, param = () => undefined, isActive, onData, onError, signal }) {
  if (signal.aborted) return;
  const watcher = { topic, param, isActive, onData, onError, polledAt: Date.now(), polling: false };
  watchers.add(watcher);
  timer ??= setInterval(check, CHECK_INTERVAL);
  signal.addEventListener(
    'abort',
    () => {
      watchers.delete(watcher);
      if (!watchers.size) stop();
    },
    { once: true },
  );
}

export function isLiveConnected() {
  return socket?.readyState === WebSocket.OPEN;
}

function check() {
  if (isLiveConnected() && Date.now() - heardAt > MAX_SILENCE) drop();
  else if (socket && !isLiveConnected() && Date.now() - startedAt > MAX_CONNECT_TIME) giveUp();
  const active = document.hidden ? [] : [...watchers].filter((watcher) => watcher.isActive());
  if (isLiveConnected()) {
    const message = JSON.stringify({ watch: active.map(({ topic, param }) => ({ topic, param: param() })) });
    if (message !== sent) socket.send(message);
    sent = message;
    return;
  }
  if (!active.length) return;
  if (!socket && Date.now() >= retryAt) connect();
  // The first tries usually succeed, so don't ask twice.
  if (failures) for (const watcher of active) poll(watcher);
}

/** Gives up on a connection. The next one is tried at once, with requests over HTTP until it is open. */
function drop() {
  const current = socket;
  socket = null;
  failures = 1;
  retryAt = 0;
  current.close();
}

/** Waits longer after every failed try. Until one succeeds, the numbers are requested over HTTP. */
function giveUp() {
  const current = socket;
  socket = null;
  failures += 1;
  retryAt = Date.now() + Math.min(MAX_RETRY_DELAY, 1000 * 2 ** failures);
  current.close();
}

function connect() {
  const url = new URL(PATH, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const current = new WebSocket(url);
  socket = current;
  sent = '';
  startedAt = Date.now();
  current.onopen = () => {
    if (socket !== current) return;
    failures = 0;
    heardAt = Date.now();
    check();
  };
  current.onmessage = ({ data }) => {
    if (socket !== current) return;
    heardAt = Date.now();
    const message = JSON.parse(data);
    for (const watcher of watchers) deliver(watcher, message);
  };
  current.onclose = () => {
    if (socket === current) giveUp();
  };
}

async function poll(watcher) {
  const { topic } = watcher;
  const param = watcher.param();
  if (watcher.polling || Date.now() - watcher.polledAt < POLL_INTERVALS[topic](param)) return;
  watcher.polling = true;
  watcher.polledAt = Date.now();
  try {
    const query = new URLSearchParams(param === undefined ? { topic } : { topic, param });
    const res = await fetch(`${PATH}?${query}`);
    if (!res.ok) throw new Error(`Server error (${res.status})`);
    deliver(watcher, { topic, param, data: await res.json() });
  } catch (error) {
    console.error('Failed to update live numbers', error);
    if (isWatched(watcher, param)) watcher.onError?.();
  } finally {
    watcher.polling = false;
  }
}

/** Ignores numbers for a range that is no longer selected, or for a page that was left. */
function deliver(watcher, { topic, param, data }) {
  if (watcher.topic === topic && isWatched(watcher, param)) watcher.onData(data);
}

function isWatched(watcher, param) {
  return watchers.has(watcher) && watcher.param() === param && watcher.isActive();
}

function stop() {
  clearInterval(timer);
  timer = undefined;
  const current = socket;
  socket = null;
  failures = 0;
  retryAt = 0;
  current?.close();
}
