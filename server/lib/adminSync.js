const log = require('./log')('admin');

/**
 * Statistics of settings sync for its admin tab: who uses it, what it stores and how well it works. Days are UTC.
 * Usage and health come from the traffic history (traffic.js), which has no users in it and is kept for a month. The
 * content of the settings is never read, only its size.
 */

const MINUTE = 60;
const DAY = 86400;
/** Requests and failures are counted in blocks of this length, see traffic.js. */
const BLOCK = 10 * MINUTE;
const DAYS = 30;
const TABLES = ['user_settings', 'user_settings_history'];
const ROUTE = '/api/settings-sync';
const MAX_LISTED = 10;
const LARGEST = 5;
/** A copy that takes this share of the limit may soon be refused. */
const NEAR_LIMIT = 0.8;

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} options
 * @param {() => import('better-sqlite3').Database} options.getTrafficDb
 * @param {{ copy: number, versions: number }} options.limits Bytes of one stored copy, and earlier versions of each account
 * @param {() => number} [options.now]
 */
function createSyncInsights(db, { getTrafficDb, limits, now = Date.now }) {
  const daysAgo = (days) => now() - days * DAY * 1000;
  /** 24 hours ago, from the start of that block, because blocks can only be counted as a whole. */
  const lastDayStart = () => Math.floor(daysAgo(1) / 1000 / BLOCK) * BLOCK;

  function accounts() {
    // The revision is the time of the last change. Without content, the copy was deleted.
    const row = db
      .prepare(
        `SELECT COUNT(s.content) AS copies, SUM(s.content IS NULL) AS deleted, SUM(s.content IS NOT NULL AND COALESCE(u.acode_pro, 0) = 1) AS syncing,
          SUM(s.content IS NOT NULL AND s.revision >= ?) AS day, SUM(s.content IS NOT NULL AND s.revision >= ?) AS week,
          SUM(s.content IS NOT NULL AND s.revision >= ?) AS month
         FROM user_settings s LEFT JOIN user u ON u.id = s.user_id`,
      )
      .get(daysAgo(1), daysAgo(7), daysAgo(DAYS));
    const syncing = row.syncing || 0;
    return {
      pro: db.prepare('SELECT COUNT(*) FROM user WHERE acode_pro = 1').pluck().get(),
      syncing,
      // Losing Pro keeps the copy, but nothing changes it any more.
      withoutPro: row.copies - syncing,
      deleted: row.deleted || 0,
      changed: { day: row.day || 0, week: row.week || 0, month: row.month || 0 },
    };
  }

  function storage() {
    const measure = (table) =>
      db
        .prepare(
          `SELECT COUNT(content) AS count, COALESCE(SUM(LENGTH(content)), 0) AS bytes, COALESCE(MAX(LENGTH(content)), 0) AS largest FROM ${table}`,
        )
        .get();
    const [copies, versions] = TABLES.map(measure);
    return {
      copies,
      versions,
      // Whole pages of the database file, so with the space that is reserved but not filled.
      used: db
        .prepare(`SELECT COALESCE(SUM(pgsize), 0) FROM dbstat WHERE name IN (${TABLES.map(() => '?')})`)
        .pluck()
        .get(...TABLES),
      nearLimit: db
        .prepare('SELECT COUNT(*) FROM user_settings WHERE LENGTH(content) >= ?')
        .pluck()
        .get(limits.copy * NEAR_LIMIT),
      limits,
    };
  }

  /** The accounts that take the most space, with their earlier versions. */
  function largest() {
    return db
      .prepare(
        `SELECT u.id, u.name, t.bytes, t.versions FROM (
          SELECT user_id, SUM(bytes) AS bytes, SUM(earlier) AS versions FROM (
            SELECT user_id, LENGTH(content) AS bytes, 0 AS earlier FROM user_settings WHERE content IS NOT NULL
            UNION ALL SELECT user_id, LENGTH(content), 1 FROM user_settings_history
          ) GROUP BY user_id ORDER BY bytes DESC LIMIT ?
        ) t JOIN user u ON u.id = t.user_id ORDER BY t.bytes DESC, u.id`,
      )
      .all(LARGEST);
  }

  /** Saves and checks that worked, for each of the last days, today last. */
  function daily(traffic) {
    const today = Math.floor(now() / 1000 / DAY);
    const rows = traffic
      .prepare(
        `SELECT block/${DAY} AS day, route, SUM(requests - errors) AS count FROM traffic_route WHERE block >= ? AND route IN (?, ?) GROUP BY 1, 2`,
      )
      .all((today - DAYS + 1) * DAY, `PATCH ${ROUTE}`, `GET ${ROUTE}`);
    const counts = new Map(rows.map(({ day, route, count }) => [`${day} ${route}`, count]));
    return Array.from({ length: DAYS }, (_, index) => today - DAYS + 1 + index).map((day) => ({
      day: new Date(day * DAY * 1000).toISOString().slice(0, 10),
      saves: counts.get(`${day} PATCH ${ROUTE}`) || 0,
      checks: counts.get(`${day} GET ${ROUTE}`) || 0,
    }));
  }

  /** Requests and server errors of the last 24 hours. */
  function lastDay(traffic) {
    const since = lastDayStart();
    const requests = traffic
      .prepare('SELECT COALESCE(SUM(requests), 0) FROM traffic_route WHERE block >= ? AND route LIKE ?')
      .pluck()
      .get(since, `%${ROUTE}%`);
    const errors = traffic
      .prepare('SELECT COALESCE(SUM(count), 0) FROM traffic_failure WHERE block >= ? AND status >= 500 AND route LIKE ?')
      .pluck()
      .get(since, `%${ROUTE}%`);
    return { requests, errors };
  }

  /** Why requests failed, server errors first. */
  function problems(traffic) {
    const today = Math.floor(now() / 1000 / DAY);
    return traffic
      .prepare(
        `SELECT status, reason, SUM(CASE WHEN block >= ? THEN count ELSE 0 END) AS day, SUM(count) AS month
         FROM traffic_failure WHERE block >= ? AND route LIKE ? GROUP BY status, reason
         ORDER BY status >= 500 DESC, month DESC, status LIMIT ?`,
      )
      .all(lastDayStart(), (today - DAYS + 1) * DAY, `%${ROUTE}%`, MAX_LISTED);
  }

  /**
   * When the server didn't run. Workers save every minute, also without any requests, so a missing minute means that
   * none was running. What they can't write they save later, so a locked database leaves no gap.
   */
  function uptime(traffic) {
    const from = Math.floor(daysAgo(DAYS) / 1000 / MINUTE) * MINUTE;
    const { first, last } = traffic.prepare('SELECT MIN(minute) AS first, MAX(minute) AS last FROM traffic_minute WHERE minute >= ?').get(from);
    if (first === null) return { since: null, share: null, down: 0, count: 0, outages: [] };
    // An outage may have started before. Only its part from there on counts.
    const before = traffic.prepare('SELECT MAX(minute) FROM traffic_minute WHERE minute < ?').pluck().get(from);
    const start = before === null ? first : from;
    const outages = traffic
      .prepare(
        `SELECT MAX(previous + ${MINUTE}, @start) AS start, minute - MAX(previous + ${MINUTE}, @start) AS seconds
         FROM (SELECT minute, LAG(minute) OVER (ORDER BY minute) AS previous FROM traffic_minute WHERE minute >= @read)
         WHERE minute - previous > ${MINUTE} AND minute > @start ORDER BY minute DESC`,
      )
      .all({ start, read: before ?? first });
    const down = outages.reduce((total, { seconds }) => total + seconds, 0);
    return {
      since: start * 1000,
      share: 1 - down / (last + MINUTE - start),
      down: down * 1000,
      count: outages.length,
      outages: outages.slice(0, MAX_LISTED).map((outage) => ({ start: outage.start * 1000, duration: outage.seconds * 1000 })),
    };
  }

  /** What is stored must be shown even if the traffic history can't be read. */
  function health() {
    try {
      const traffic = getTrafficDb();
      return { daily: daily(traffic), lastDay: lastDay(traffic), problems: problems(traffic), uptime: uptime(traffic) };
    } catch (error) {
      log.error('Traffic of settings sync not loaded', { error });
      return null;
    }
  }

  function summary() {
    return { accounts: accounts(), storage: storage(), largest: largest(), health: health() };
  }

  return { summary };
}

module.exports = { createSyncInsights };
