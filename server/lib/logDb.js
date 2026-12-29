const { hash } = require('node:crypto');
const path = require('node:path');
const Database = require('better-sqlite3');
const { LEVELS } = require('./log');

/**
 * The log of all cluster workers, for the admin Logs tab (see log.js). It has its own file, so that frequent writes never lock
 * the main database, and it can be deleted while the server is stopped.
 *
 * - `log`: equal lines of 10 minutes are one row with a count. A line that comes again gets a new id, so the highest id is always
 *   the latest line. `key` stays the same
 * - `log_size`: bytes per level, because adding them up would mean reading everything
 */
const TABLES = `
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  level INTEGER NOT NULL,
  area TEXT NOT NULL,
  message TEXT NOT NULL,
  details TEXT NOT NULL,
  stack TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  count INTEGER NOT NULL,
  size INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_log_level ON log(level);
CREATE TABLE IF NOT EXISTS log_size (level INTEGER PRIMARY KEY, bytes INTEGER NOT NULL);`;
const DAY = 86400000;
const MB = 1000 * 1000;
/** Each level has its own room, so that none can push out another. Together with the WAL file they stay below 100 MB. */
const LIMITS = [
  { days: 1, bytes: 5 * MB },
  { days: 7, bytes: 48 * MB },
  { days: 30, bytes: 15 * MB },
  { days: 30, bytes: 22 * MB },
];
/** Of a row without its texts, with its places in the indexes. */
const ROW_BYTES = 150;
const PAGE_BYTES = 4096;
const REPEAT_MS = 10 * 60 * 1000;
/** Everything here blocks the worker, so it is done in steps of a few milliseconds. */
const PRUNE_ROWS = 100;
const FREE_PAGES = 50;
/** Free pages are used again, so a few of them may stay. */
const SPARE_PAGES = 500;
const READ_ROWS = 2000;
const WAL_PAGES = 250;

let shared;

function openLogDb(file) {
  // A very short wait, because it blocks the worker. The next batch tries again.
  const db = new Database(file, { timeout: 20 });
  try {
    // Only has an effect before there are tables. Without it, deleted rows would never make the file smaller.
    db.pragma('auto_vacuum = INCREMENTAL');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma(`wal_autocheckpoint = ${WAL_PAGES}`);
    db.pragma(`journal_size_limit = ${WAL_PAGES * PAGE_BYTES}`);
    db.exec(TABLES);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function getLogDb() {
  shared ??= openLogDb(path.resolve(__dirname, '../../data/logs.sqlite3'));
  return shared;
}

/** What makes two lines equal. */
function lineKey({ level, area, message, details, stack, lastAt }) {
  return [Math.floor(lastAt / REPEAT_MS), level, area, message, details, stack].join('\n');
}

/** @param {{ level: number, area: string, message: string, details: string, stack: string, firstAt: number, lastAt: number, count: number }[]} lines */
function saveLines(db, lines) {
  db.transaction(() => {
    const remove = db.prepare('DELETE FROM log WHERE key=? RETURNING first_at AS firstAt, last_at AS lastAt, count, size');
    const insert = db.prepare('INSERT INTO log(key,level,area,message,details,stack,first_at,last_at,count,size) VALUES(?,?,?,?,?,?,?,?,?,?)');
    const grow = db.prepare('INSERT INTO log_size(level,bytes) VALUES(?,?) ON CONFLICT(level) DO UPDATE SET bytes=bytes+excluded.bytes');
    for (const line of lines) {
      const { level, area, message, details, stack } = line;
      // Starts with the time, so that lines of the same time are side by side in the index, which is much faster.
      const key = `${Math.floor(line.lastAt / REPEAT_MS).toString(36)}-${hash('sha1', lineKey(line), 'base64url').slice(0, 12)}`;
      const size = spaceOf(ROW_BYTES + Buffer.byteLength(message) + Buffer.byteLength(details) + Buffer.byteLength(stack));
      const saved = remove.get(key);
      const firstAt = Math.min(line.firstAt, saved?.firstAt ?? line.firstAt);
      const lastAt = Math.max(line.lastAt, saved?.lastAt ?? line.lastAt);
      insert.run(key, level, area, message, details, stack, firstAt, lastAt, line.count + (saved?.count ?? 0), size);
      if (!saved) grow.run(level, size);
    }
  }).immediate();
}

/** The share of a page that a row takes. Only whole rows fit on one, so long ones leave a large part of it empty. */
function spaceOf(bytes) {
  if (bytes > PAGE_BYTES) return Math.ceil(bytes / PAGE_BYTES) * PAGE_BYTES;
  return Math.floor(PAGE_BYTES / Math.floor(PAGE_BYTES / bytes));
}

/** One small step, for any worker: deletes the oldest lines that are too old or too many, and gives their space back. */
function pruneLines(db, now) {
  for (const [level, { days, bytes: limit }] of LIMITS.entries()) {
    // Asked first, because most of the time there is nothing to do, and that needs no lock.
    if (findOld(db, level, now - days * DAY, limit, 1).length) {
      db.transaction(() => {
        const old = findOld(db, level, now - days * DAY, limit, PRUNE_ROWS);
        const remove = db.prepare('DELETE FROM log WHERE id=?');
        for (const { id } of old) remove.run(id);
        db.prepare('UPDATE log_size SET bytes=bytes-? WHERE level=?').run(
          old.reduce((total, { size }) => total + size, 0),
          level,
        );
      }).immediate();
    }
  }
  if (db.pragma('freelist_count', { simple: true }) > SPARE_PAGES) db.pragma(`incremental_vacuum(${FREE_PAGES})`);
}

function findOld(db, level, cutoff, limit, rows) {
  let bytes = db.prepare('SELECT bytes FROM log_size WHERE level=?').pluck().get(level) ?? 0;
  const oldest = db.prepare('SELECT id, last_at AS lastAt, size FROM log WHERE level=? ORDER BY id LIMIT ?').all(level, rows);
  return oldest.filter(({ lastAt, size }) => {
    if (lastAt >= cutoff && bytes <= limit) return false;
    bytes -= size;
    return true;
  });
}

/**
 * The latest lines first. Reads in small steps, so that a search through everything never holds up other requests.
 * @param {object} filter
 * @param {string} [filter.level]
 * @param {string} [filter.area]
 * @param {string} [filter.text]
 * @param {number} [filter.from] In ms, as `to`
 * @param {number} [filter.to]
 * @param {number} [filter.before] Only lines with a lower id, to load older ones
 * @param {number} [filter.after] Only lines with a higher id, to load new ones
 * @param {number} limit
 * @returns {Promise<{ lines: object[], more: boolean }>}
 */
async function readLines(db, { level, area, text, from, to, before = Number.MAX_SAFE_INTEGER, after = 0 }, limit) {
  const ofLevel = level ? `level=${LEVELS.indexOf(level)} AND` : '';
  const where = [
    area && ['area=?', area],
    from && ['last_at>=?', from],
    to && ['first_at<=?', to],
    text && ["(area || ' ' || message || ' ' || details || ' ' || stack) LIKE ? ESCAPE '\\'", `%${text.replace(/[\\%_]/g, '\\$&')}%`],
  ].filter(Boolean);
  const findStep = db.prepare(`SELECT MIN(id) FROM (SELECT id FROM log WHERE ${ofLevel} id<? AND id>? ORDER BY id DESC LIMIT ${READ_ROWS})`).pluck();
  const read = db.prepare(`SELECT id, key, level, area, message, details, stack, first_at AS firstAt, last_at AS lastAt, count FROM log
    WHERE ${ofLevel} id<? AND id>=? ${where.map(([condition]) => `AND ${condition}`).join(' ')} ORDER BY id DESC LIMIT ?`);
  const lines = [];
  let end = before;
  while (lines.length <= limit) {
    const start = findStep.get(end, after);
    if (start === null) break;
    lines.push(...read.all(end, start, ...where.map(([, value]) => value), limit + 1 - lines.length));
    end = start;
    await new Promise(setImmediate);
  }
  return {
    lines: lines.slice(0, limit).map((line) => ({ ...line, level: LEVELS[line.level] })),
    more: lines.length > limit,
  };
}

/** Changes whenever there is something new. */
function newestLine(db) {
  return db.prepare('SELECT MAX(id) FROM log').pluck().get() ?? 0;
}

module.exports = { LIMITS, openLogDb, getLogDb, lineKey, saveLines, pruneLines, readLines, newestLine };
