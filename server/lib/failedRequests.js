const { AsyncLocalStorage } = require('node:async_hooks');
const { STATUS_CODES } = require('node:http');
const path = require('node:path');
const { format } = require('node:util');

/**
 * Which requests failed and why, for the admin Traffic tab. Equal failures are counted together in 10-minute blocks,
 * with the latest examples, so that bots asking for missing pages can't push out the failures that matter.
 * What is stored passes `redact`: no query strings, IP addresses, email addresses or tokens.
 */

const BLOCK = 600;
const DAY = 86400;
/** In seconds. There is no live view: a failure is worth looking at for longer than five minutes. */
const RANGES = { live: 3600, '1h': 3600, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
const KINDS = { all: [400, 599], server: [500, 599], refused: [400, 499] };
const MAX_EXAMPLES = 5;
const MAX_LISTED = 100;
/** Different failures kept per block. Others are counted together. */
const MAX_PER_BLOCK = 300;
/** Kept in memory while the database can't be written. */
const MAX_UNSAVED = 1000;
const OTHER = { route: 'Other endpoints', reason: 'Other reasons' };
/** The value after a name such as `password`, also in quotes with spaces in it. */
const SECRET =
  /\b((?:access|refresh|purchase|id)?[_-]?(?:token|password|secret|otp|authorization|cookie))(["']?\s*[=:]\s*)(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|(?:bearer\s+)?[^\s"',}&]+)/gi;
const ROOT = path.resolve(__dirname, '../..');

/** The request that code is running for. */
const current = new AsyncLocalStorage();
/** The same by request, because it gets lost while a body is read. */
const contexts = new WeakMap();

const TABLE = `CREATE TABLE IF NOT EXISTS traffic_failure (
  block INTEGER NOT NULL,
  status INTEGER NOT NULL,
  route TEXT NOT NULL,
  reason TEXT NOT NULL,
  count INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  examples TEXT NOT NULL,
  PRIMARY KEY(block, status, route, reason)
) WITHOUT ROWID;`;

function createFailureLog() {
  /** @type {Map<string, { block: number, status: number, route: string, reason: string, count: number, examples: object[] }>} */
  const unsaved = new Map();

  function add({ time, status, route, reason, ...example }) {
    const block = Math.floor(time / 1000 / BLOCK) * BLOCK;
    const text = redact(reason || STATUS_CODES[status] || 'Unknown reason', 200);
    const key = JSON.stringify([block, status, route, text]);
    if (!unsaved.has(key)) {
      if (unsaved.size >= MAX_UNSAVED) return;
      unsaved.set(key, { block, status, route, reason: text, count: 0, examples: [] });
    }
    const failure = unsaved.get(key);
    failure.count += 1;
    failure.examples = [{ time, ...example }, ...failure.examples].slice(0, MAX_EXAMPLES);
  }

  /** Call it in a transaction, and `clear` after that. Other workers may have saved the same failure. */
  function save(db) {
    const find = db.prepare('SELECT examples FROM traffic_failure WHERE block=? AND status=? AND route=? AND reason=?');
    const count = db.prepare('SELECT COUNT(*) AS count FROM traffic_failure WHERE block=?');
    const write = db.prepare(`INSERT INTO traffic_failure(block,status,route,reason,count,last_at,examples) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(block,status,route,reason) DO UPDATE SET count=count+excluded.count, last_at=MAX(last_at,excluded.last_at), examples=excluded.examples`);
    for (const failure of unsaved.values()) {
      const { block, status } = failure;
      let { route, reason } = failure;
      let saved = find.get(block, status, route, reason);
      if (!saved && count.get(block).count >= MAX_PER_BLOCK) {
        ({ route, reason } = OTHER);
        saved = find.get(block, status, route, reason);
      }
      const examples = [...failure.examples, ...(saved ? JSON.parse(saved.examples) : [])].sort((a, b) => b.time - a.time).slice(0, MAX_EXAMPLES);
      write.run(block, status, route, reason, failure.count, examples[0].time, JSON.stringify(examples));
    }
  }

  return { add, save, clear: () => unsaved.clear() };
}

/**
 * Server errors first, then the most frequent ones.
 * @returns {{ failures: object[], more: boolean } | null} null for an unknown range or kind
 */
function readFailures(db, { range, kind = 'all', time }) {
  if (!Object.hasOwn(RANGES, range) || !Object.hasOwn(KINDS, kind)) return null;
  const from = Math.floor((time / 1000 - RANGES[range]) / BLOCK) * BLOCK;
  // With MAX() SQLite takes the other columns, here the examples, from the row that has the maximum.
  const rows = db
    .prepare(`SELECT status, route, reason, SUM(count) AS count, MAX(last_at) AS lastAt, examples FROM traffic_failure
      WHERE block>=? AND status BETWEEN ? AND ? GROUP BY status, route, reason
      ORDER BY status>=500 DESC, SUM(count) DESC, lastAt DESC LIMIT ?`)
    .all(from, ...KINDS[kind], MAX_LISTED + 1);
  return {
    failures: rows.slice(0, MAX_LISTED).map(({ examples, ...row }) => ({ ...row, examples: JSON.parse(examples) })),
    more: rows.length > MAX_LISTED,
  };
}

/** Runs `next` so that the answer of the request, and what it logs, can be looked up with `describe`. */
function watch(req, res, next) {
  const context = {};
  const { send } = res;
  res.send = function (body) {
    if (this.statusCode >= 400) context.reason ??= readReason(body);
    return send.call(this, body);
  };
  contexts.set(req, context);
  current.run(context, next);
  return function describe() {
    return {
      reason: context.reason,
      // Only for server errors: their answer rarely says what went wrong.
      ...(res.statusCode >= 500 && context.logged && { detail: context.logged }),
      method: req.method,
      path: readPath(req.originalUrl),
      client: clientName(req.headers),
    };
  };
}

/** Middleware for after the body parsers, so that what is logged from there on still belongs to its request. */
function resume(req, _res, next) {
  const context = contexts.get(req);
  if (context) current.run(context, next);
  else next();
}

/** Handlers log an error before they answer with a general text, so what they log tells why a request failed. */
function watchConsole(target = console) {
  const { error: original } = target;
  target.error = (...values) => {
    const context = current.getStore();
    if (context) {
      try {
        context.logged = describeLog(values);
      } catch {
        // Logging must always work.
      }
    }
    original.apply(target, values);
  };
  return () => {
    target.error = original;
  };
}

function describeLog(values) {
  const error = values.find((value) => value instanceof Error);
  if (!error) return redact(format(...values), 500);
  const own = String(error.stack)
    .split('\n')
    .find((line) => line.includes(`${ROOT}${path.sep}`) && !line.includes('node_modules') && !line.includes(__filename));
  const place = own?.slice(own.indexOf(ROOT) + ROOT.length + 1).match(/^[^:)]+:\d+/)?.[0];
  return `${redact(`${error.name}: ${error.message}`, 500)}${place ? ` (${place})` : ''}`;
}

function readReason(body) {
  let value = body;
  if (typeof body === 'string') {
    if (body.length > 5000 || /^\s*</.test(body)) return undefined;
    if (!/^\s*\{/.test(body)) return body.trim() || undefined;
    try {
      value = JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  if (!value || Buffer.isBuffer(value)) return undefined;
  const reason = [value.error?.message, value.error, value.message].find((text) => typeof text === 'string' && text.trim());
  return reason?.trim();
}

function readPath(url) {
  const [pathname] = url.split('?');
  let text = pathname;
  try {
    text = decodeURIComponent(pathname);
  } catch {
    // Shown as it was sent.
  }
  return redact(text, 200);
}

/** Leaves out what could identify someone or give access. */
function redact(value, length) {
  return (
    String(value)
      // Never cut a secret in half first, or the rest of it would no longer look like one.
      .slice(0, 20000)
      .replace(/(https?:\/\/[^\s?#"'()]+)[?#][^\s"')]*/gi, '$1')
      .replace(/[^\s@"'<>(),;:/=]+@[^\s@"'<>(),;:/]+\.[a-z]{2,}/gi, '[email]')
      .replace(SECRET, '$1$2[hidden]')
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
      .replace(/(?:\b[0-9a-f]{1,4})?(?::[0-9a-f]{0,4}){3,7}\b/gi, '[ip]')
      .replace(/[\w-]{24,}/g, (text) => (/\d/.test(text) && /[a-z]/i.test(text) ? '[hidden]' : text))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, length)
  );
}

function clientName({ 'user-agent': agent = '', origin = '' }) {
  if (!agent || /bot|crawl|spider|slurp|curl|wget|python|scan|go-http|java\/|okhttp|axios|node|headless/i.test(agent)) return 'Bot or script';
  const system = /iPhone|iPad|iPod/.test(agent) ? 'iOS' : (/Android/.exec(agent) || /Windows|Mac OS|CrOS|Linux/.exec(agent) || [''])[0];
  const name = { 'Mac OS': 'macOS', CrOS: 'ChromeOS' }[system] ?? system;
  const isApp = /^(?:https:\/\/localhost|acode:\/\/)/.test(origin) || /; wv\)/.test(agent);
  if (isApp) return name ? `${name} app` : 'App';
  return name ? `${name} browser` : 'Unknown';
}

module.exports = { TABLE, createFailureLog, readFailures, watch, resume, watchConsole, redact };
