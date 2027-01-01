import fs from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import createLog from '../../server/lib/log';
import createRedirect from '../../server/lib/promotionRedirect';
import store from '../../server/lib/promotions';
import shareRequests from '../../server/migrations/022_share_promotion_requests';

let db;
const promo = (label = 'Example') => ({
  label,
  url: 'https://example.com/?campaign=one',
  icon: 'https://example.com/icon.png',
  link_text: 'Description',
});
const request = (headers = {}, source = 'app_https') => ({ method: 'GET', query: { source }, headers });
function loadEntity(filename, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(new URL(`../../server/entities/${filename}.js`, import.meta.url), 'utf8'), {
    module,
    console,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked entity dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}
function initializeEntities() {
  const Entity = loadEntity('entity', { '../lib/db': db, '../lib/log': createLog });
  const Promotion = loadEntity('promotion', { './entity': Entity });
  const PromotionClickDay = loadEntity('promotionClickDay', { './entity': Entity, './promotion': Promotion });
  const PromotionViewDay = loadEntity('promotionViewDay', { './entity': Entity, './promotion': Promotion });
  const PromotionRequestDay = loadEntity('promotionRequestDay', { './entity': Entity });
  return { Promotion, PromotionClickDay, PromotionViewDay, PromotionRequestDay };
}
beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  initializeEntities();
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});
it('preserves IDs, caps active records and archives/restores without losing clicks', () => {
  const rows = store.savePromotions([promo('a'), promo('b'), promo('c')], db);
  const id = rows[0].id;
  store.recordClick(id, request(), db);
  rows[0].label = 'Edited';
  expect(store.savePromotions(rows, db)[0].id).toBe(id);
  for (const invalid of [[...rows, promo()], [rows[0], rows[0]], [{ ...promo(), id: 'missing' }], [{ ...promo(), url: 'javascript:alert(1)' }]]) {
    expect(() => store.savePromotions(invalid, db)).toThrow();
    expect(store.listPromotions(false, db)).toHaveLength(3);
  }
  store.savePromotions(rows.slice(1), db);
  expect(store.listPromotions(true, db)[0].id).toBe(id);
  store.savePromotions(rows, db);
  expect(store.analytics(id, db).total.clicks).toBe(1);
});
it('saves one promotion without changing other cards or its analytics', () => {
  const rows = store.savePromotions([promo('a'), promo('b'), promo('c')], db);
  store.recordClick(rows[0].id, request(), db);
  const updated = store.savePromotion({ ...rows[0], label: 'Edited' }, db);
  expect(updated.id).toBe(rows[0].id);
  expect(updated.label).toBe('Edited');
  expect(store.listPromotions(false, db).slice(1)).toEqual(rows.slice(1));
  expect(store.analytics(updated.id, db).total.clicks).toBe(1);
  expect(() => store.savePromotion(promo('fourth'), db)).toThrow('Only three');
  expect(() => store.savePromotion({ ...rows[0], id: 'missing' }, db)).toThrow('Unknown promotion ID');
  expect(() => store.savePromotion({ ...rows[0], archived: 'false' }, db)).toThrow('Invalid archive status');
});
it('archives, creates and restores individual promotions within the active limit', () => {
  const rows = store.savePromotions([promo('a'), promo('b'), promo('c')], db);
  const archived = store.savePromotion({ ...rows[0], archived: 1 }, db);
  expect(store.listPromotions(true, db)).toEqual([archived]);
  const created = store.savePromotion(promo('new'), db);
  expect(created.id).toBeTruthy();
  expect(() => store.savePromotion({ ...archived, archived: 0 }, db)).toThrow('Only three');
  expect(store.listPromotions(true, db)).toEqual([archived]);
  store.savePromotion({ ...created, archived: 1 }, db);
  expect(store.savePromotion({ ...archived, archived: 0 }, db).id).toBe(rows[0].id);
  expect(store.listPromotions(false, db).map((row) => row.id)).toEqual([rows[1].id, rows[2].id, rows[0].id]);
});
it('separates origin and OS, aggregates atomically and fills zero days', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  const now = new Date('2026-10-23T12:00:00Z');
  const req = request({ 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile' });
  expect(store.clickContext(req)).toEqual({ origin: 'acode://localhost', device: 'Mobile', os: 'iOS' });
  store.recordClick(id, req, db, now);
  store.recordClick(id, req, db, now);
  const analytics = store.analytics(id, db, now);
  expect(analytics.total).toEqual({ impressions: 0, clicks: 2 });
  expect(analytics.recent).toEqual({ impressions: 0, clicks: 2 });
  expect(analytics.daily).toHaveLength(30);
  expect(analytics.daily.at(-1).clicks).toBe(2);
  expect(analytics.daily[0].clicks).toBe(0);
  expect(analytics.operatingSystems).toEqual([{ name: 'iOS', impressions: 0, clicks: 2, ratedClicks: 0 }]);
  expect(store.clickContext(request({}, 'garbage'))).toEqual({ origin: 'unknown', os: 'Unknown', device: 'Unknown' });
});
it('compares impressions with clicks, leaving days before the first impression unknown', () => {
  const [a, b] = store.savePromotions([promo('a'), promo('b')], db);
  const yesterday = new Date('2026-10-22T12:00:00Z');
  const today = new Date('2026-10-23T12:00:00Z');
  const app = request({ origin: 'https://localhost', 'user-agent': 'Android Mobile' });
  store.recordClick(a.id, app, db, yesterday);
  expect(store.recordImpression(a.id, { ...app, method: 'POST' }, db, today)).toBe(true);
  store.recordImpression(a.id, request({}, 'web'), db, today);
  const analytics = store.analytics(a.id, db, today);
  expect(analytics.recent).toEqual({ impressions: 2, clicks: 1 });
  expect(analytics.daily.at(-2)).toEqual({ day: '2026-10-22', impressions: null, clicks: 1 });
  expect(analytics.daily.at(-1)).toEqual({ day: '2026-10-23', impressions: 2, clicks: 0 });
  // The click of yesterday is from before impressions were counted, so it is not in the clicks for the rate.
  expect(analytics.origins[0]).toEqual({ name: 'https://localhost', impressions: 1, clicks: 1, ratedClicks: 0 });
  expect(analytics.devices.concat(analytics.operatingSystems).every((group) => group.ratedClicks === 0)).toBe(true);
  expect(analytics.origins).toHaveLength(2);
  expect(store.analytics(b.id, db, today).recent).toEqual({ impressions: 0, clicks: 0 });
  // Old counts leave the 30-day window but stay in the totals.
  const later = store.analytics(a.id, db, new Date('2027-01-01T00:00:00Z'));
  expect(later.recent).toEqual({ impressions: 0, clicks: 0 });
  expect(later.total).toEqual({ impressions: 2, clicks: 1 });
});
it('counts a list request once however many promotions it returns', () => {
  store.savePromotions([promo('a'), promo('b'), promo('c')], db);
  const today = new Date('2026-10-23T12:00:00Z');
  const app = request({ 'user-agent': 'Android Mobile' });
  store.recordRequest(app, db, today);
  store.recordRequest(app, db, today);
  store.recordRequest(request({}, 'web'), db, today);
  const analytics = store.requestAnalytics(db, today);
  expect(analytics.total).toEqual({ requests: 3 });
  expect(analytics.recent).toEqual({ requests: 3 });
  expect(analytics.daily).toHaveLength(30);
  expect(analytics.daily.at(-1)).toEqual({ day: '2026-10-23', requests: 3 });
  expect(analytics.daily.at(-2)).toEqual({ day: '2026-10-22', requests: null });
  expect(analytics.origins[0]).toEqual({ name: 'https://localhost', requests: 2 });
});
it('moves earlier per-promotion requests to the shared count without multiplying them', () => {
  const [a, b] = store.savePromotions([promo('a'), promo('b')], db);
  const insert = db.prepare('INSERT INTO promotion_view_day(promotion_id,day,origin,device,os,requests,impressions) VALUES(?,?,?,?,?,?,?)');
  insert.run(a.id, '2026-10-23', 'https://localhost', 'Mobile', 'Android', 10, 4);
  insert.run(b.id, '2026-10-23', 'https://localhost', 'Mobile', 'Android', 8, 3);
  insert.run(a.id, '2026-10-23', 'https://acode.app', 'Desktop', 'macOS', 0, 1);
  shareRequests.up(db);
  expect(db.prepare('SELECT * FROM promotion_request_day').all()).toEqual([
    { day: '2026-10-23', origin: 'https://localhost', device: 'Mobile', os: 'Android', requests: 10 },
  ]);
  expect(store.analytics(a.id, db).total.impressions).toBe(5);
});
it('accepts impressions for archived promotions, rejects unknown IDs and ignores bots', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  store.savePromotions([], db);
  expect(store.recordImpression(id, request(), db)).toBe(true);
  for (const invalid of [undefined, 'missing', { id }, 1]) expect(store.recordImpression(invalid, request(), db)).toBe(false);
  const bot = request({ 'user-agent': 'Googlebot' });
  store.recordImpression(id, bot, db);
  store.recordRequest(bot, db);
  store.recordRequest({ ...request(), method: 'HEAD' }, db);
  expect(store.analytics(id, db).total).toEqual({ impressions: 1, clicks: 0 });
  expect(store.requestAnalytics(db).total).toEqual({ requests: 0 });
});
it.each([
  ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', 'Mobile'],
  ['iPad that reports a Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'Tablet'],
  ['native networking', 'Acode/1 CFNetwork/1568.100.1 Darwin/24.0.0', 'Unknown'],
])('recognizes the iOS app behind the Android origin: %s', (_name, ua, device) => {
  const headers = { origin: 'https://localhost', 'user-agent': ua };
  const ios = { origin: 'acode://localhost', os: 'iOS', device };
  expect(store.clickContext({ method: 'GET', query: {}, headers })).toEqual(ios);
  expect(store.clickContext(request(headers, 'app_https'))).toEqual(ios);
  expect(store.clickContext(request(headers, 'app_acode'))).toEqual(ios);
});
it('keeps Android apps and Mac website visitors out of the iOS app', () => {
  const android = { origin: 'https://localhost', 'user-agent': 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile' };
  expect(store.clickContext(request(android))).toEqual({ origin: 'https://localhost', os: 'Android', device: 'Mobile' });
  const mac = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' };
  expect(store.clickContext(request(mac, 'web'))).toMatchObject({ os: 'macOS', device: 'Desktop' });
});
it('shows older iOS app rows under the iOS app without changing them', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  const insert = db.prepare('INSERT INTO promotion_click_day VALUES(?,?,?,?,?,?)');
  insert.run(id, '2026-10-23', 'https://localhost', 'Mobile', 'iOS', 5);
  insert.run(id, '2026-10-23', 'https://localhost', 'Desktop', 'macOS', 3);
  insert.run(id, '2026-10-23', 'https://localhost', 'Mobile', 'Android', 2);
  const { origins, devices, operatingSystems } = store.analytics(id, db, new Date('2026-10-23T12:00:00Z'));
  const clicks = (rows) => Object.fromEntries(rows.map((row) => [row.name, row.clicks]));
  expect(clicks(origins)).toEqual({ 'acode://localhost': 8, 'https://localhost': 2 });
  expect(clicks(operatingSystems)).toEqual({ iOS: 8, Android: 2 });
  expect(clicks(devices)).toEqual({ Mobile: 7, Tablet: 3 });
});
it('counts CUBOT phones, which are not bots', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  const phone = request({ 'user-agent': 'Mozilla/5.0 (Linux; Android 11; CUBOT KINGKONG 5) Mobile' });
  store.recordRequest(phone, db);
  store.recordImpression(id, phone, db);
  store.recordClick(id, phone, db);
  expect(store.analytics(id, db).total).toEqual({ impressions: 1, clicks: 1 });
  expect(store.requestAnalytics(db).total).toEqual({ requests: 1 });
});
it('does not count HEAD, prefetch or recognized bot requests', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  for (const req of [
    { ...request(), method: 'HEAD' },
    request({ 'sec-purpose': 'prefetch' }),
    request({ purpose: 'prefetch' }),
    request({ 'user-agent': 'Googlebot' }),
  ])
    store.recordClick(id, req, db);
  expect(store.analytics(id, db).total.clicks).toBe(0);
});
it('keeps archived redirects working and redirects despite counter failures', () => {
  const [{ id }] = store.savePromotions([promo()], db);
  store.savePromotions([], db);
  const res = { set: vi.fn(), redirect: vi.fn(), status: vi.fn().mockReturnThis(), send: vi.fn() };
  const next = vi.fn();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  createRedirect(
    () => db,
    () => {
      throw new Error('disk full');
    },
  )({ ...request(), params: { id } }, res, next);
  expect(res.redirect).toHaveBeenCalledWith(302, promo().url);
  expect(next).not.toHaveBeenCalled();
  createRedirect(() => db)({ ...request(), params: { id: 'missing' } }, res, next);
  expect(res.status).toHaveBeenCalledWith(404);
  log.mockRestore();
});
it('requires an explicit valid tracking origin and rejects tracking paths regardless of case', () => {
  for (const value of ['', 'not a URL', 'ftp://go.acode.app', 'https://go.acode.app/p/123']) {
    vi.stubEnv('PROMOTION_TRACKING_ORIGIN', value);
    expect(() => store.trackingOrigin()).toThrow();
  }
  vi.stubEnv('PROMOTION_TRACKING_ORIGIN', 'https://tracking.example');
  for (const host of ['go.acode.app', 'go.dev.acode.app', 'acode.app', 'dev.acode.app', 'tracking.example']) {
    for (const prefix of ['p', 'P'])
      expect(() => store.savePromotion({ ...promo(), url: `https://${host}/${prefix}/self` }, db)).toThrow(store.PromotionValidationError);
  }
  expect(store.listPromotions(false, db)).toEqual([]);
});
it('returns safe validation errors and delegates unexpected admin failures to the server handler', () => {
  const source = fs.readFileSync(new URL('../../server/apis/admin.js', import.meta.url), 'utf8');
  const snippet = source.slice(source.indexOf("router.put('/promotions'"), source.indexOf('const modePluginsFile'));
  const promotionStore = {
    ...store,
    savePromotions: (items) => store.savePromotions(items, db),
    savePromotion: (item) => store.savePromotion(item, db),
    analytics: (id) => store.analytics(id, db),
  };
  let handler;
  vm.runInNewContext(snippet, {
    router: {
      put: (_path, callback) => {
        handler = callback;
      },
    },
    promotionStore,
  });
  const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
  for (const body of [undefined, {}, { promotion: { ...promo(), url: 'javascript:alert(1)' } }]) {
    const res = response();
    const next = vi.fn();
    handler({ body }, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error).toMatch(/Promotions must be an array|Invalid url URL/);
    expect(next).not.toHaveBeenCalled();
  }
  const res = response();
  handler({ body: { promotion: promo() } }, res, vi.fn());
  expect(res.json.mock.calls[0][0].promotion).toMatchObject({ label: 'Example' });
  const failure = new Error('Internal database details');
  promotionStore.savePromotion = () => {
    throw failure;
  };
  const failedResponse = response();
  const next = vi.fn();
  handler({ body: { promotion: promo() } }, failedResponse, next);
  expect(next).toHaveBeenCalledWith(failure);
  expect(failedResponse.json).not.toHaveBeenCalled();
});
it('uses configured tracking origin and exact source matching', () => {
  vi.stubEnv('PROMOTION_TRACKING_ORIGIN', 'https://go.dev.acode.app');
  vi.stubEnv('HOST', 'https://dev.acode.app');
  expect(store.trackingOrigin()).toBe('https://go.dev.acode.app');
  expect(store.sourceForRequest(request({ origin: 'acode://localhost' }))).toBe('app_acode');
  expect(store.sourceForRequest(request({ referer: 'https://dev.acode.app/plugins' }))).toBe('web');
  expect(store.sourceForRequest(request({ origin: 'https://localhost.evil.example' }))).toBe('unknown');
  expect(() => store.validatePromotions([{ ...promo(), url: 'https://go.dev.acode.app/p/123' }])).toThrow();
});

it('public API preserves legacy fields, emits tracking URLs and never exposes analytics or destinations', () => {
  vi.stubEnv('PROMOTION_TRACKING_ORIGIN', 'https://go.dev.acode.app');
  vi.stubEnv('HOST', 'https://dev.acode.app');
  store.savePromotions([promo()], db);
  let handler;
  let impressionHandler;
  const limiter = () => {};
  const requestLimiter = () => {};
  const recordRequest = vi.fn((req) => store.recordRequest(req, db));
  const router = {
    get: (path, middleware, callback) => {
      expect(path).toBe('/');
      expect(middleware).toBe(requestLimiter);
      handler = callback;
    },
    post: (path, middleware, callback) => {
      expect(path).toBe('/impressions');
      expect(middleware).toBe(limiter);
      impressionHandler = callback;
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../server/apis/promotions.js', import.meta.url), 'utf8'), {
    module: { exports: {} },
    require: (name) => {
      if (name === '../entities/promotionClickDay') return initializeEntities().PromotionClickDay;
      if (name === '../entities/promotionViewDay') return initializeEntities().PromotionViewDay;
      if (name === '../entities/promotionRequestDay') return initializeEntities().PromotionRequestDay;
      if (name === '../lib/rateLimits') return { promotionImpressionLimiter: limiter, promotionRequestLimiter: requestLimiter };
      if (name === 'express') return { Router: () => router };
      if (name === '../lib/log') return createLog;
      if (name === '../lib/promotions')
        return {
          ...store,
          listPromotions: () => store.listPromotions(false, db),
          recordRequest,
          recordImpression: (id, req) => store.recordImpression(id, req, db),
        };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  const res = { set: vi.fn(), json: vi.fn() };
  const next = vi.fn();
  handler(request({ origin: 'https://localhost' }), res, next);
  const [row] = res.json.mock.calls[0][0];
  expect(Object.keys(row).sort()).toEqual(['icon', 'id', 'label', 'link_text', 'url']);
  expect(row.url).toBe(`https://go.dev.acode.app/p/${row.id}?source=app_https`);
  expect(row.label).toBe(promo().label);
  expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(next).not.toHaveBeenCalled();
  expect(store.requestAnalytics(db).total.requests).toBe(1);

  handler(request({ origin: 'https://localhost' }, 'app_acode'), res, next);
  expect(res.json.mock.calls[1][0][0].url).toMatch(/\?source=app_acode$/);

  // Over the rate limit, promotions are served without a write.
  recordRequest.mockClear();
  handler({ ...request(), skipPromotionCount: true }, res, next);
  expect(res.json.mock.calls[2][0]).toHaveLength(1);
  expect(recordRequest).not.toHaveBeenCalled();

  // A failed count must not stop promotions from being served.
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  recordRequest.mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  handler(request(), res, next);
  expect(res.json).toHaveBeenCalledTimes(4);
  expect(next).not.toHaveBeenCalled();
  log.mockRestore();

  const reply = { status: vi.fn().mockReturnThis(), json: vi.fn(), sendStatus: vi.fn() };
  impressionHandler({ ...request(), method: 'POST', body: { id: row.id } }, reply, next);
  expect(reply.sendStatus).toHaveBeenCalledWith(204);
  expect(store.analytics(row.id, db).total.impressions).toBe(1);
  impressionHandler({ ...request(), method: 'POST', body: undefined }, reply, next);
  expect(reply.status).toHaveBeenCalledWith(400);
});

it('entity initialization creates tables idempotently and preserves existing records and counters', async () => {
  const [{ id }] = store.savePromotions([promo()], db);
  store.recordClick(id, request(), db);
  const { Promotion, PromotionClickDay } = initializeEntities();
  expect(Promotion.table).toBe('promotion');
  expect(PromotionClickDay.table).toBe('promotion_click_day');
  expect(await Promotion.get([Promotion.ID, id])).toMatchObject([{ id, label: 'Example' }]);
  expect(await PromotionClickDay.get([PromotionClickDay.PROMOTION_ID, id], { orderBy: 'day DESC' })).toMatchObject([{ clicks: 1 }]);
  expect(store.analytics(id, db).total.clicks).toBe(1);
});
