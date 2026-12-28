const Database = require('better-sqlite3');
const { createSyncInsights } = require('../../server/lib/adminSync');
const { openTrafficDb } = require('../../server/lib/trafficDb');

const NOW = Date.parse('2026-12-25T10:00:30Z');
const HOUR = 3600;
const DAY = 24 * HOUR;
const SECONDS = Math.floor(NOW / 1000);
const TODAY = Math.floor(SECONDS / DAY) * DAY;
const limits = { copy: 1000, versions: 20 };
let db;
let traffic;
let sync;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT, acode_pro INTEGER);
    CREATE TABLE user_settings (user_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, dictionary INTEGER NOT NULL, content BLOB);
    CREATE TABLE user_settings_history (user_id INTEGER NOT NULL, revision INTEGER NOT NULL, dictionary INTEGER NOT NULL, content BLOB NOT NULL,
      PRIMARY KEY (user_id, revision)) WITHOUT ROWID;
  `);
  traffic = openTrafficDb(':memory:');
  sync = createSyncInsights(db, { getTrafficDb: () => traffic, limits, now: () => NOW });
});

afterEach(() => {
  db.close();
  traffic.close();
});

const user = (id, name, pro) => db.prepare('INSERT INTO user VALUES (?, ?, ?)').run(id, name, pro);
const copy = (id, daysAgo, size) =>
  db.prepare('INSERT INTO user_settings VALUES (?, ?, 1, ?)').run(id, NOW - daysAgo * DAY * 1000, size === null ? null : Buffer.alloc(size));
const version = (id, revision, size) => db.prepare('INSERT INTO user_settings_history VALUES (?, ?, 1, ?)').run(id, revision, Buffer.alloc(size));
const route = (block, name, requests, errors = 0, duration = 0) =>
  traffic.prepare('INSERT INTO traffic_route(block,route,requests,errors,duration) VALUES(?,?,?,?,?)').run(block, name, requests, errors, duration);
const failure = (block, status, name, reason, count) =>
  traffic.prepare("INSERT INTO traffic_failure VALUES(?,?,?,?,?,?,'[]')").run(block, status, name, reason, count, block * 1000);
const minutes = (...values) => {
  for (const minute of values) traffic.prepare("INSERT INTO traffic_minute(minute,latency) VALUES(?,'[]')").run(minute);
};

it('counts who syncs, apart from copies that were deleted or are kept without Pro', () => {
  user(1, 'Ann', 1);
  user(2, 'Ben', 1);
  user(3, 'Cid', null);
  user(4, 'Dee', 1);
  user(5, 'Eve', 1);
  copy(1, 0.5, 100);
  copy(2, 3, 850);
  copy(3, 20, 50);
  copy(4, 0, null);
  const { accounts } = sync.summary();
  expect(accounts).toEqual({ pro: 4, syncing: 2, withoutPro: 1, deleted: 1, changed: { day: 1, week: 2, month: 3 } });
});

it('measures the settings, their earlier versions and the space in the file', () => {
  user(1, 'Ann', 1);
  user(2, 'Ben', 1);
  user(4, 'Dee', 1);
  copy(1, 0, 100);
  copy(2, 0, 800);
  copy(4, 0, null);
  version(1, 1, 400);
  version(1, 2, 500);
  const { storage, largest } = sync.summary();
  expect(storage).toMatchObject({
    copies: { count: 2, bytes: 900, largest: 800 },
    versions: { count: 2, bytes: 900, largest: 500 },
    nearLimit: 1,
    limits,
  });
  expect(storage.used).toBe(2 * 4096);
  expect(largest).toEqual([
    { id: 1, name: 'Ann', bytes: 1000, versions: 2 },
    { id: 2, name: 'Ben', bytes: 800, versions: 0 },
  ]);
});

it('adds up the blocks of a day, and leaves out failed requests and other endpoints', () => {
  route(TODAY, 'PATCH /api/settings-sync', 5, 2, 50);
  route(TODAY + 600, 'PATCH /api/settings-sync', 4);
  route(TODAY, 'GET /api/settings-sync', 7);
  route(TODAY, 'GET /api/settings-sync/history', 3);
  route(TODAY, 'GET /api/plugins', 100, 0, 9999);
  route(TODAY - 29 * DAY, 'GET /api/settings-sync', 6);
  route(TODAY - 30 * DAY, 'GET /api/settings-sync', 9);
  const { daily, lastDay } = sync.summary().health;
  expect(daily).toHaveLength(30);
  expect(daily[0]).toEqual({ day: '2026-11-26', saves: 0, checks: 6 });
  expect(daily.at(-1)).toEqual({ day: '2026-12-25', saves: 7, checks: 7 });
  expect(lastDay.requests).toBe(19);
});

it('lists why requests failed, with server errors first', () => {
  const old = TODAY - 5 * DAY;
  failure(old, 409, 'PATCH /api/settings-sync', 'Conflict', 20);
  failure(TODAY, 409, 'PATCH /api/settings-sync', 'Conflict', 2);
  failure(TODAY, 401, 'GET /api/settings-sync (refused)', 'Not logged in.', 4);
  failure(TODAY, 500, 'GET /api/settings-sync', 'Broken', 1);
  failure(old, 500, 'GET /api/settings-sync', 'Broken', 2);
  failure(TODAY, 500, 'GET /api/plugins', 'Broken', 50);
  const { problems, lastDay } = sync.summary().health;
  expect(problems).toEqual([
    { status: 500, reason: 'Broken', day: 1, month: 3 },
    { status: 409, reason: 'Conflict', day: 2, month: 22 },
    { status: 401, reason: 'Not logged in.', day: 4, month: 4 },
  ]);
  expect(lastDay.errors).toBe(1);
});

it('finds the minutes in which the server did not run', () => {
  const start = TODAY;
  minutes(start, start + 60, start + 240, start + 300, start + 480, start + 540);
  expect(sync.summary().health.uptime).toEqual({
    since: start * 1000,
    share: 0.6,
    down: 240000,
    count: 2,
    outages: [
      { start: (start + 360) * 1000, duration: 120000 },
      { start: (start + 120) * 1000, duration: 120000 },
    ],
  });
});

it('counts an outage that started before the last 30 days from there on', () => {
  const from = Math.floor(SECONDS / 60) * 60 - 30 * DAY;
  minutes(from - 600, from - 540, from + 300, from + 360, from + 420, from + 480, from + 540);
  expect(sync.summary().health.uptime).toEqual({
    since: from * 1000,
    share: 0.5,
    down: 300000,
    count: 1,
    outages: [{ start: from * 1000, duration: 300000 }],
  });
});

it('does not count an outage that ended before the last 30 days', () => {
  const from = Math.floor(SECONDS / 60) * 60 - 30 * DAY;
  minutes(from - 600, from - 60, from, from + 60);
  expect(sync.summary().health.uptime).toMatchObject({ since: from * 1000, share: 1, count: 0, outages: [] });
});

it('counts the last 24 hours from the start of a block', () => {
  // It is 10:00:30, so the block of yesterday at 10:00 is still running into the last 24 hours.
  const block = TODAY - DAY + 10 * HOUR;
  for (const start of [block, block - 600]) {
    route(start, 'GET /api/settings-sync', 5);
    failure(start, 500, 'GET /api/settings-sync', 'Broken', 2);
  }
  const { lastDay, problems } = sync.summary().health;
  expect(lastDay).toEqual({ requests: 5, errors: 2 });
  expect(problems).toEqual([{ status: 500, reason: 'Broken', day: 2, month: 4 }]);
});

it('gives zeros without any data, and the storage also without the traffic history', () => {
  const { accounts, storage, largest, health } = sync.summary();
  expect(accounts).toEqual({ pro: 0, syncing: 0, withoutPro: 0, deleted: 0, changed: { day: 0, week: 0, month: 0 } });
  expect(storage).toMatchObject({ copies: { count: 0, bytes: 0, largest: 0 }, nearLimit: 0 });
  expect(largest).toEqual([]);
  expect(health).toMatchObject({ lastDay: { requests: 0, errors: 0 }, problems: [], uptime: { since: null, share: null, outages: [] } });

  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const broken = () => {
    throw new Error('database is locked');
  };
  const summary = createSyncInsights(db, { getTrafficDb: broken, limits, now: () => NOW }).summary();
  expect(summary).toMatchObject({ health: null, storage: { nearLimit: 0 } });
  expect(log).toHaveBeenCalledOnce();
  log.mockRestore();
});
