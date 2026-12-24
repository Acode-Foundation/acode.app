const { sourceForRequest } = require('./promotions');

const EVENTS = ['view', 'tap', 'purchase'];
const SOURCES = ['ad', 'settings', 'theme', 'icon', 'other'];
const PLATFORMS = ['Android', 'iOS'];
const APP_ORIGINS = ['app_https', 'app_acode'];
const DAYS = 30;

const SUM_EVENTS = EVENTS.map((event) => `COALESCE(SUM(CASE WHEN event='${event}' THEN count END),0) AS ${event}`).join(',');

/**
 * Adds one to today's total. Only the app reports events, so any other origin is refused.
 * The iOS app sends Android's origin through its native proxy, so the body names the platform.
 * @returns {boolean} Whether the event was counted
 */
function recordEvent(req, db = require('./db'), now = new Date()) {
  const { event, source, platform } = req.body || {};
  if (!APP_ORIGINS.includes(sourceForRequest(req)) || !PLATFORMS.includes(platform)) return false;
  if (!EVENTS.includes(event) || !SOURCES.includes(source)) return false;
  db.prepare(`INSERT INTO pro_event_day(day,event,source,platform,count) VALUES(?,?,?,?,1)
    ON CONFLICT(day,event,source,platform) DO UPDATE SET count=count+1`).run(now.toISOString().slice(0, 10), event, source, platform);
  return true;
}

function summarizeEvents(db = require('./db'), now = new Date()) {
  const days = Array.from({ length: DAYS }, (_, index) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - DAYS + 1 + index)).toISOString().slice(0, 10),
  );
  const none = Object.fromEntries(EVENTS.map((event) => [event, 0]));
  const since = days[0];
  const group = (field) =>
    db.prepare(`SELECT ${field} AS name,${SUM_EVENTS} FROM pro_event_day WHERE day>=? GROUP BY ${field} ORDER BY view DESC, name`).all(since);
  const byDay = new Map(group('day').map(({ name, ...counts }) => [name, counts]));
  return {
    total: db.prepare(`SELECT ${SUM_EVENTS} FROM pro_event_day`).get(),
    recent: db.prepare(`SELECT ${SUM_EVENTS} FROM pro_event_day WHERE day>=?`).get(since),
    daily: days.map((day) => ({ day, ...none, ...byDay.get(day) })),
    sources: group('source'),
    platforms: group('platform'),
  };
}

module.exports = { recordEvent, summarizeEvents };
