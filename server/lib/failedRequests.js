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
/** Different server errors, and as many refused requests, kept per block. Others are counted together. */
const MAX_PER_BLOCK = 300;
/** Of each kind, kept in memory while the database can't be written. */
const MAX_UNSAVED = 1000;
/** Older failures are merged into one block per day. */
const KEEP_BLOCKS_DAYS = 2;
/** Messages kept per request. */
const MAX_LOGGED = 3;
const OTHER = { route: 'Other endpoints', reason: 'Other reasons' };
/** The value after a name such as `password` or `client_secret`, also in quotes with spaces in it. */
const SECRET =
  /\b([\w-]{0,40}(?:token|password|passwd|secret|otp|authorization|cookie|signature|api[_-]?key))(["']?\s{0,5}[=:]\s{0,5})(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|(?:(?:bearer|basic|token|digest)\s+)?[^\s"',}&]+)/gi;
/** Matching takes longer the longer a text is, and anyone can send a long URL. */
const MAX_TEXT = 2000;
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
  /** Counted apart, so that bots can't push out server errors. */
  const size = { server: 0, refused: 0 };

  function add({ time, status, route, reason, ...example }) {
    const block = Math.floor(time / 1000 / BLOCK) * BLOCK;
    const text = redact(reason || STATUS_CODES[status] || 'Unknown reason', 200);
    const key = JSON.stringify([block, status, route, text]);
    if (!unsaved.has(key)) {
      const kind = status >= 500 ? 'server' : 'refused';
      if (size[kind] >= MAX_UNSAVED) return;
      size[kind] += 1;
      unsaved.set(key, { block, status, route, reason: text, count: 0, examples: [] });
    }
    const failure = unsaved.get(key);
    failure.count += 1;
    failure.examples = [{ time, ...example }, ...failure.examples].slice(0, MAX_EXAMPLES);
  }

  /** Call it in a transaction, and `clear` after that. Other workers may have saved the same failure. */
  function save(db) {
    const find = db.prepare('SELECT examples FROM traffic_failure WHERE block=? AND status=? AND route=? AND reason=?');
    const count = db.prepare('SELECT COUNT(*) AS count FROM traffic_failure WHERE block=? AND status BETWEEN ? AND ?');
    const write = db.prepare(`INSERT INTO traffic_failure(block,status,route,reason,count,last_at,examples) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(block,status,route,reason) DO UPDATE SET count=count+excluded.count, last_at=MAX(last_at,excluded.last_at), examples=excluded.examples`);
    for (const failure of unsaved.values()) {
      const { block, status } = failure;
      let { route, reason } = failure;
      let saved = find.get(block, status, route, reason);
      if (!saved && count.get(block, ...KINDS[status >= 500 ? 'server' : 'refused']).count >= MAX_PER_BLOCK) {
        ({ route, reason } = OTHER);
        saved = find.get(block, status, route, reason);
      }
      const examples = [...failure.examples, ...(saved ? JSON.parse(saved.examples) : [])].sort((a, b) => b.time - a.time).slice(0, MAX_EXAMPLES);
      write.run(block, status, route, reason, failure.count, examples[0].time, JSON.stringify(examples));
    }
  }

  function clear() {
    unsaved.clear();
    size.server = 0;
    size.refused = 0;
  }

  return { add, save, clear };
}

/**
 * Server errors first, then the most frequent ones.
 * @returns {{ failures: object[], more: boolean } | null} null for an unknown range or kind
 */
function readFailures(db, { range, kind = 'all', time }) {
  if (!Object.hasOwn(RANGES, range) || !Object.hasOwn(KINDS, kind)) return null;
  // Older blocks start at midnight, so a long range does too.
  const align = RANGES[range] > DAY ? DAY : BLOCK;
  const from = Math.floor((time / 1000 - RANGES[range]) / align) * align;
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

/** Every worker may run this: blocks that are merged already start at midnight and are left alone. */
function pruneFailures(db, minute, cutoff) {
  db.prepare('DELETE FROM traffic_failure WHERE block<?').run(cutoff);
  const before = (Math.floor(minute / DAY) - KEEP_BLOCKS_DAYS) * DAY;
  const old = `block<? AND block%${DAY}<>0`;
  db.prepare(`INSERT INTO traffic_failure(block,status,route,reason,count,last_at,examples)
    SELECT block/${DAY}*${DAY},status,route,reason,SUM(count),MAX(last_at),examples FROM traffic_failure WHERE ${old} GROUP BY 1,status,route,reason
    ON CONFLICT(block,status,route,reason) DO UPDATE SET count=count+excluded.count, last_at=excluded.last_at, examples=excluded.examples`).run(
    before,
  );
  db.prepare(`DELETE FROM traffic_failure WHERE ${old}`).run(before);
}

/** Runs `next` so that the answer of the request, and what it logs, can be looked up with `describe`. */
function watch(req, res, next) {
  const context = { logged: [] };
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
      ...(res.statusCode >= 500 && context.logged.length && { detail: context.logged.join('\n') }),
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
        // The first ones, because a cleanup that fails afterwards is not the cause.
        if (context.logged.length < MAX_LOGGED) {
          const text = describeLog(values);
          if (!context.logged.includes(text)) context.logged.push(text);
        }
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
  let text = String(value);
  // A word that was cut in half could be a secret that no longer looks like one.
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT).replace(/[^\s/]{1,200}$/, '…');
  return text
    .replace(/[^\s"'()]+/g, withoutQuery)
    .replace(/[^\s@"'<>(),;:/=]{1,64}(?:@|%40)[^\s@"'<>(),;:/]{1,255}\.[a-z]{2,}/gi, '[email]')
    .replace(SECRET, '$1$2[hidden]')
    .replace(/\+\d[\d -]{6,16}\d\b/g, '[phone]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
    .replace(/(?:\b[0-9a-f]{1,4})?(?::[0-9a-f]{0,4}){3,7}\b/gi, '[ip]')
    .replace(/[\w-]{24,}/g, (word) => (/\d/.test(word) && /[a-z]/i.test(word) ? '[hidden]' : word))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, length);
}

/** A web address without its query string and fragment. Other words stay the same. */
function withoutQuery(word) {
  return word.includes('://') ? word.split(/[?#]/, 1)[0] : word;
}

function clientName({ 'user-agent': agent = '', origin = '' }) {
  if (!agent || /bot|crawl|spider|slurp|curl|wget|python|scan|go-http|java\/|okhttp|axios|node|headless/i.test(agent)) return 'Bot or script';
  const system = /iPhone|iPad|iPod/.test(agent) ? 'iOS' : (/Android/.exec(agent) || /Windows|Mac OS|CrOS|Linux/.exec(agent) || [''])[0];
  const name = { 'Mac OS': 'macOS', CrOS: 'ChromeOS' }[system] ?? system;
  const isApp = /^(?:https:\/\/localhost|acode:\/\/)/.test(origin) || /; wv\)/.test(agent);
  if (isApp) return name ? `${name} app` : 'App';
  return name ? `${name} browser` : 'Unknown';
}

module.exports = { TABLE, createFailureLog, readFailures, pruneFailures, watch, resume, watchConsole, redact };
