const { randomUUID } = require('node:crypto');
const { getPublicOrigin } = require('./publicMetadata');

const MAX_PROMOTIONS = 3;
const ANDROID_APP_ORIGIN = 'https://localhost';
const IOS_APP_ORIGIN = 'acode://localhost';
const DAYS = 30;
class PromotionValidationError extends Error {}
function trackingOrigin() {
  const value = process.env.PROMOTION_TRACKING_ORIGIN;
  if (!value) throw new Error('PROMOTION_TRACKING_ORIGIN must be configured');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid promotion tracking origin');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Invalid promotion tracking origin');
  return url.origin;
}
function validatePromotions(items) {
  if (!Array.isArray(items)) throw new PromotionValidationError('Promotions must be an array');
  return items.map((item) => {
    if (!item || typeof item !== 'object') throw new PromotionValidationError('Invalid promotion');
    const result = {};
    for (const key of ['url', 'icon', 'label', 'link_text']) {
      if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > (key === 'url' || key === 'icon' ? 2048 : 300))
        throw new PromotionValidationError(`Invalid ${key}`);
      result[key] = item[key].trim();
    }
    for (const key of ['url', 'icon']) {
      let url;
      try {
        url = new URL(result[key]);
      } catch {
        throw new PromotionValidationError(`Invalid ${key} URL`);
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new PromotionValidationError(`Invalid ${key} URL`);
      const ownHosts = new Set([
        'acode.app',
        'dev.acode.app',
        'go.acode.app',
        'go.dev.acode.app',
        new URL(getPublicOrigin()).hostname,
        new URL(getPublicOrigin(process.env.PROMOTION_TRACKING_ORIGIN)).hostname,
      ]);
      if (key === 'url' && ownHosts.has(url.hostname) && /^\/p(?:\/|$)/i.test(url.pathname))
        throw new PromotionValidationError('Destination cannot be a tracking URL');
    }
    if (item.id !== undefined) {
      if (typeof item.id !== 'string' || !item.id) throw new PromotionValidationError('Invalid promotion ID');
      result.id = item.id;
    }
    return result;
  });
}
function savePromotions(items, db = require('./db')) {
  const rows = validatePromotions(items);
  if (rows.length > MAX_PROMOTIONS) throw new PromotionValidationError('Only three promotions can be active');
  const ids = rows.filter((row) => row.id).map((row) => row.id);
  if (new Set(ids).size !== ids.length) throw new PromotionValidationError('Duplicate promotion ID');
  return db
    .transaction(() => {
      for (const id of ids)
        if (!db.prepare('SELECT id FROM promotion WHERE id = ?').get(id)) throw new PromotionValidationError('Unknown promotion ID');
      db.prepare('UPDATE promotion SET archived = 1 WHERE archived = 0').run();
      rows.forEach((row, position) => {
        if (row.id)
          db.prepare('UPDATE promotion SET url=?, label=?, icon=?, link_text=?, position=?, archived=0 WHERE id=?').run(
            row.url,
            row.label,
            row.icon,
            row.link_text,
            position,
            row.id,
          );
        else
          db.prepare('INSERT INTO promotion(id,url,label,icon,link_text,position) VALUES(?,?,?,?,?,?)').run(
            randomUUID(),
            row.url,
            row.label,
            row.icon,
            row.link_text,
            position,
          );
      });
      return listPromotions(false, db);
    })
    .immediate();
}
function savePromotion(item, db = require('./db')) {
  const [row] = validatePromotions([item]);
  if (item.archived !== undefined && ![0, 1].includes(item.archived)) throw new PromotionValidationError('Invalid archive status');
  return db
    .transaction(() => {
      const existing = row.id ? db.prepare('SELECT * FROM promotion WHERE id=?').get(row.id) : null;
      if (row.id && !existing) throw new PromotionValidationError('Unknown promotion ID');
      const archived = item.archived ?? existing?.archived ?? 0;
      const active = listPromotions(false, db);
      if (!archived && !active.some((entry) => entry.id === row.id) && active.length >= MAX_PROMOTIONS)
        throw new PromotionValidationError('Only three promotions can be active');
      const position = existing && !existing.archived ? existing.position : Math.max(-1, ...active.map((entry) => entry.position)) + 1;
      const id = row.id || randomUUID();
      if (existing)
        db.prepare('UPDATE promotion SET url=?, label=?, icon=?, link_text=?, position=?, archived=? WHERE id=?').run(
          row.url,
          row.label,
          row.icon,
          row.link_text,
          position,
          archived,
          id,
        );
      else
        db.prepare('INSERT INTO promotion(id,url,label,icon,link_text,position,archived) VALUES(?,?,?,?,?,?,?)').run(
          id,
          row.url,
          row.label,
          row.icon,
          row.link_text,
          position,
          archived,
        );
      return db.prepare('SELECT * FROM promotion WHERE id=?').get(id);
    })
    .immediate();
}
function listPromotions(archived = false, db = require('./db')) {
  return db.prepare('SELECT * FROM promotion WHERE archived=? ORDER BY position, id').all(Number(archived));
}
function sourceForRequest(req) {
  for (const value of [req.headers.origin, req.headers.referer]) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol === 'acode:' && url.host === 'localhost') return 'app_acode';
      if (url.origin === 'https://localhost') return 'app_https';
      if (url.origin === getPublicOrigin()) return 'web';
    } catch {
      /* Missing or opaque origins remain unknown. */
    }
  }
  return 'unknown';
}
/**
 * The iOS app sends Android's origin through its native proxy, so versions that don't send `source=app_acode`
 * are recognized by user agent. The app never runs on a Mac browser: iPads report themselves as one.
 */
function promotionSource(req) {
  const source = ['web', 'app_https', 'app_acode'].includes(req.query?.source) ? req.query.source : sourceForRequest(req);
  const ua = req.headers['user-agent'] || '';
  if (source === 'app_https' && !/Android/i.test(ua) && /iPhone|iPad|iPod|Macintosh|CFNetwork|Darwin/i.test(ua)) return 'app_acode';
  return source;
}
function clickContext(req) {
  const source = promotionSource(req);
  const origin = { web: getPublicOrigin(), app_https: ANDROID_APP_ORIGIN, app_acode: IOS_APP_ORIGIN }[source] || 'unknown';
  const ua = req.headers['user-agent'] || '';
  let os = 'Unknown';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua) || source === 'app_acode') os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Macintosh|Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  let device = 'Unknown';
  if (/iPad|Tablet/i.test(ua) || (os === 'Android' && !/Mobile/i.test(ua)) || (os === 'iOS' && /Macintosh/i.test(ua))) device = 'Tablet';
  else if (/Mobile|iPhone|iPod/i.test(ua)) device = 'Mobile';
  else if (['Windows', 'macOS', 'Linux', 'ChromeOS'].includes(os)) device = 'Desktop';
  return { origin, os, device };
}
/** Rows saved before the iOS app was recognized have Android's origin. */
function correctIosRow(row) {
  if (row.origin !== ANDROID_APP_ORIGIN || !['iOS', 'macOS'].includes(row.os)) return row;
  return { ...row, origin: IOS_APP_ORIGIN, os: 'iOS', device: row.os === 'macOS' ? 'Tablet' : row.device };
}
function isAutomated(req) {
  return (
    // CUBOT is a phone brand, and Android includes the model in the user agent.
    /(?<!cu)bot|crawler|spider|preview|slurp/i.test(req.headers['user-agent'] || '') ||
    /prefetch|prerender/i.test(`${req.headers['sec-purpose'] || ''} ${req.headers.purpose || ''}`)
  );
}
/** Adds one to today's total for a metric. `table` and `metric` are never user input. */
function increment(table, metric, id, req, db, now) {
  const { origin, os, device } = clickContext(req);
  db.prepare(`INSERT INTO ${table}(promotion_id,day,origin,device,os,${metric}) VALUES(?,?,?,?,?,1)
    ON CONFLICT(promotion_id,day,origin,device,os) DO UPDATE SET ${metric}=${metric}+1`).run(id, now.toISOString().slice(0, 10), origin, device, os);
}
function recordClick(id, req, db = require('./db'), now = new Date()) {
  if (req.method !== 'GET' || isAutomated(req)) return;
  increment('promotion_click_day', 'clicks', id, req, db, now);
}
/** Counts one request for the list, however many promotions it returns. */
function recordRequest(req, db = require('./db'), now = new Date()) {
  if (req.method !== 'GET' || isAutomated(req)) return;
  const { origin, os, device } = clickContext(req);
  db.prepare(`INSERT INTO promotion_request_day(day,origin,device,os,requests) VALUES(?,?,?,?,1)
    ON CONFLICT(day,origin,device,os) DO UPDATE SET requests=requests+1`).run(now.toISOString().slice(0, 10), origin, device, os);
}
/**
 * Counts a promotion the website or the app put on screen. Archived ones count too, since the app shows a cached list.
 * @returns {boolean} Whether the promotion exists
 */
function recordImpression(id, req, db = require('./db'), now = new Date()) {
  if (typeof id !== 'string' || !db.prepare('SELECT id FROM promotion WHERE id=?').get(id)) return false;
  if (!isAutomated(req)) increment('promotion_view_day', 'impressions', id, req, db, now);
  return true;
}
function recentDays(now) {
  return Array.from({ length: DAYS }, (_, index) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - DAYS + 1 + index)).toISOString().slice(0, 10),
  );
}
/**
 * @param {object[]} rows Counts of the last 30 days
 * @param {string[]} metrics Names of the counts, the first one ordering the groups
 * @param {Record<string, string | null>} since Day of the first count, for metrics that were added later
 */
function summarize(rows, days, metrics, since) {
  const sum = (part) => Object.fromEntries(metrics.map((metric) => [metric, part.reduce((total, row) => total + row[metric], 0)]));
  const group = (field) =>
    [...new Set(rows.map((row) => row[field]))]
      .map((name) => ({ name, ...sum(rows.filter((row) => row[field] === name)) }))
      .sort((a, b) => metrics.reduce((order, metric) => order || b[metric] - a[metric], 0));
  return {
    recent: sum(rows),
    daily: days.map((day) => {
      const sums = sum(rows.filter((row) => row.day === day));
      // A day before a newer metric's first count is unknown, not zero.
      for (const metric of Object.keys(since)) if (!since[metric] || day < since[metric]) sums[metric] = null;
      return { day, ...sums };
    }),
    devices: group('device'),
    operatingSystems: group('os'),
    origins: group('origin'),
  };
}
/** Impressions and clicks of one promotion. */
function analytics(id, db = require('./db'), now = new Date()) {
  const days = recentDays(now);
  const rows = db
    .prepare(`SELECT day,origin,device,os,0 AS impressions,clicks FROM promotion_click_day WHERE promotion_id=? AND day>=? AND day<=?
      UNION ALL SELECT day,origin,device,os,impressions,0 AS clicks FROM promotion_view_day WHERE promotion_id=? AND impressions>0 AND day>=? AND day<=?`)
    .all(id, days[0], days.at(-1), id, days[0], days.at(-1))
    .map(correctIosRow);
  const { clicks } = db.prepare('SELECT COALESCE(SUM(clicks),0) AS clicks FROM promotion_click_day WHERE promotion_id=?').get(id);
  const { impressions, since } = db
    .prepare(`SELECT COALESCE(SUM(impressions),0) AS impressions, MIN(CASE WHEN impressions>0 THEN day END) AS since
      FROM promotion_view_day WHERE promotion_id=?`)
    .get(id);
  const summary = summarize(rows, days, ['clicks', 'impressions'], { impressions: since });
  // A click rate only counts the clicks since impressions are counted, as the rate of all does, so each group has those too.
  const rated = rows.filter((row) => since && row.day >= since);
  const withRated = (groups, field) =>
    groups.map((group) => ({ ...group, ratedClicks: rated.reduce((total, row) => total + (row[field] === group.name ? row.clicks : 0), 0) }));
  return {
    total: { impressions, clicks },
    ...summary,
    devices: withRated(summary.devices, 'device'),
    operatingSystems: withRated(summary.operatingSystems, 'os'),
    origins: withRated(summary.origins, 'origin'),
  };
}
/** Requests for the promotion list, which all active promotions share. */
function requestAnalytics(db = require('./db'), now = new Date()) {
  const days = recentDays(now);
  const rows = db.prepare('SELECT * FROM promotion_request_day WHERE day>=? AND day<=?').all(days[0], days.at(-1)).map(correctIosRow);
  const { requests, since } = db.prepare('SELECT COALESCE(SUM(requests),0) AS requests, MIN(day) AS since FROM promotion_request_day').get();
  return { total: { requests }, ...summarize(rows, days, ['requests'], { requests: since }) };
}
module.exports = {
  MAX_PROMOTIONS,
  PromotionValidationError,
  trackingOrigin,
  validatePromotions,
  savePromotions,
  savePromotion,
  listPromotions,
  sourceForRequest,
  promotionSource,
  clickContext,
  recordClick,
  recordRequest,
  recordImpression,
  analytics,
  requestAnalytics,
};
