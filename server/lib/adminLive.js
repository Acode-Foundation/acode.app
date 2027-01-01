const cookieParser = require('cookie-parser');
const { WebSocketServer } = require('ws');
const { getPublicOrigin } = require('./publicMetadata');
const log = require('./log')('admin');

const LIVE_PATH = '/api/admin/live';
const TICK_MS = 1000;
const SESSION_CHECK_MS = 60000;
const PING_MS = 30000;
const MAX_CLIENTS = 50;
const MAX_TOPICS = 5;
/** A client this far behind skips updates instead of filling the server's memory. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const CLOSE_WAIT_MS = 2000;
const ALIVE = JSON.stringify({ alive: true });
const parseCookies = cookieParser();

/**
 * Pushes numbers to open admin panels. The client sends the list of what it shows, such as
 * `{ "watch": [{ "topic": "traffic", "param": "live" }] }`, and gets `{ topic, param, data }` messages.
 * @param {object} options
 * @param {Record<string, { interval: (param?: string) => number, read: (param?: string) => any }>} options.topics
 * @param {(req: object) => Promise<object | null>} options.authenticate Returns the signed-in web user
 */
function createAdminLive({ topics, authenticate }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  /** @type {Map<string, { topic: string, param?: string, sentAt: number, json: string, reading: boolean }>} */
  const feeds = new Map();
  let ticks = 0;
  let timer;
  let closing = false;

  wss.on('connection', (ws, req) => {
    ws.watching = new Map();
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', (error) => log.warn('Live connection of the admin panel failed', { error }));
    ws.on('message', (message) => {
      if (!watch(ws, message)) ws.close(1008, 'Invalid message');
    });
    ws.request = req;
    if (!timer) {
      timer = setInterval(tick, TICK_MS);
      timer.unref();
    }
  });

  /** Other upgrade requests are answered as plain HTTP, as they were before the server had a socket. */
  function shouldUpgrade(req) {
    return req.headers.upgrade?.toLowerCase() === 'websocket' && req.url.split('?', 1)[0] === LIVE_PATH;
  }

  async function handleUpgrade(req, socket, head) {
    const ignoreError = () => {};
    socket.on('error', ignoreError);
    try {
      // Browsers send cookies with a socket from any site, so the page has to be ours.
      if (!isOwnOrigin(req)) return refuse(socket, '403 Forbidden');
      if (!(await isAdmin(req))) return refuse(socket, '401 Unauthorized');
      if (closing || wss.clients.size >= MAX_CLIENTS) return refuse(socket, '503 Service Unavailable');
      if (socket.destroyed) return;
      socket.off('error', ignoreError);
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } catch (error) {
      log.error('Live connection of the admin panel not opened', { error });
      refuse(socket, '500 Internal Server Error');
    }
  }

  async function isAdmin({ headers }) {
    // A new object each time, because the session lookup caches its result on the request.
    const req = { headers: { cookie: headers.cookie } };
    parseCookies(req, null, () => {});
    return Boolean((await authenticate(req))?.isAdmin);
  }

  function watch(ws, message) {
    let list;
    try {
      list = JSON.parse(message).watch;
    } catch {
      return false;
    }
    if (!Array.isArray(list) || list.length > MAX_TOPICS) return false;
    const watching = new Map();
    for (const item of list) {
      const topic = item?.topic;
      const param = item?.param;
      if (typeof topic !== 'string' || !Object.hasOwn(topics, topic) || !['undefined', 'string'].includes(typeof param) || param?.length > 20)
        return false;
      const key = JSON.stringify([topic, param]);
      // What this client got last, so that a new watcher gets the numbers at once.
      watching.set(key, ws.watching.get(key));
      if (!feeds.has(key)) feeds.set(key, { topic, param, sentAt: 0, json: '', reading: false });
    }
    ws.watching = watching;
    tick(false);
    return true;
  }

  function tick(scheduled = true) {
    const watched = new Set([...wss.clients].flatMap((ws) => [...ws.watching.keys()]));
    for (const [key, feed] of feeds) {
      if (!watched.has(key)) feeds.delete(key);
      else if (Date.now() - feed.sentAt >= topics[feed.topic].interval(feed.param)) update(key, feed);
      else send(key, feed);
    }
    if (scheduled === false) return;
    ticks += 1;
    if (ticks % (PING_MS / TICK_MS) === 0) ping();
    if (ticks % (SESSION_CHECK_MS / TICK_MS) === 0) checkSessions();
    if (!wss.clients.size) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  async function update(key, feed) {
    if (feed.reading) return;
    feed.reading = true;
    feed.sentAt = Date.now();
    try {
      const data = await topics[feed.topic].read(feed.param);
      if (data) feed.json = JSON.stringify({ topic: feed.topic, param: feed.param, data });
      send(key, feed);
    } catch (error) {
      log.error('Live numbers of the admin panel not loaded', { error, topic: feed.topic });
    } finally {
      feed.reading = false;
    }
  }

  function send(key, { json }) {
    if (!json) return;
    for (const ws of wss.clients) {
      if (ws.readyState !== ws.OPEN || !ws.watching.has(key) || ws.watching.get(key) === json || ws.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      ws.watching.set(key, json);
      ws.send(json);
    }
  }

  /**
   * Finds dead connections, and keeps proxies from closing quiet ones. A page can't see pings, so it gets a message
   * too and reconnects when that stays away (see client/pages/admin/live.js).
   */
  function ping() {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
      ws.send(ALIVE);
    }
  }

  /** Signing out or losing the admin role ends the connection too. */
  async function checkSessions() {
    for (const ws of wss.clients) {
      const allowed = await isAdmin(ws.request).catch(() => false);
      if (!allowed) ws.close(4401, 'Signed out');
    }
  }

  /**
   * For when the worker stops: a page connects again at once, to another worker. Sockets are not requests, so the
   * server would wait for them forever.
   * @returns {Promise<void>} when all are closed
   */
  function close() {
    closing = true;
    clearInterval(timer);
    timer = undefined;
    for (const ws of wss.clients) {
      ws.close(1012, 'Restarting');
      // A page that doesn't answer must not keep the worker.
      setTimeout(() => ws.terminate(), CLOSE_WAIT_MS).unref();
    }
    return new Promise((resolve) => wss.close(resolve));
  }

  return { shouldUpgrade, handleUpgrade, checkSessions, ping, close, wss };
}

function isOwnOrigin({ headers }) {
  try {
    const { host, origin } = new URL(headers.origin);
    return host === headers.host?.toLowerCase() || origin === getPublicOrigin();
  } catch {
    return false;
  }
}

function refuse(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

module.exports = { createAdminLive, LIVE_PATH };
