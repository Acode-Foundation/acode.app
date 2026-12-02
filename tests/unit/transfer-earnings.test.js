import Module from 'node:module';
import path from 'node:path';
import Database from 'better-sqlite3';

// The real calculation, entities and ownership split against one database, so the per-window queries
// that decide who is paid after a transfer are exercised, not only the period math.
const root = path.resolve(import.meta.dirname, '../..');
const FREE = 'com.foxdebug.acodefree';
const TRANSFERRED_AT = '2026-10-16 12:00:00';
let db;
let calcEarnings;
const cached = new Map();

beforeEach(() => {
  db = new Database(':memory:');
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === '../lib/db' || request === './db') return db;
    if (request === './earningsReview') return { assertClear: async () => {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    for (const key of Object.keys(require.cache)) {
      if (/server\/(entities\/|lib\/(db|calcEarnings|pluginOwnership)\.js)/.test(key)) {
        cached.set(key, require.cache[key]);
        delete require.cache[key];
      }
    }
    for (const entity of ['user', 'plugin', 'comment']) require(path.join(root, 'server/entities', entity));
    calcEarnings = require(path.join(root, 'server/lib/calcEarnings'));
  } finally {
    Module._load = originalLoad;
  }

  db.exec(`INSERT INTO user (id, name, email, password) VALUES (1, 'Old owner', 'old@example.com', 'x'), (2, 'New owner', 'new@example.com', 'x'), (3, 'Other', 'other@example.com', 'x');
    INSERT INTO plugin (id, sku, name, user_id) VALUES ('moved', 'moved', 'Moved', 2), ('kept', 'kept', 'Kept', 3);
    INSERT INTO plugin_transfer (plugin_id, plugin_name, from_user_id, to_user_id, agreement_version, created_at)
      VALUES ('moved', 'Moved', 1, 2, 'v', '${TRANSFERRED_AT}');`);
  const downloads = [
    ['moved', '2026-10-01 00:00:00'],
    ['moved', '2026-10-16 11:59:59'],
    ['moved', TRANSFERRED_AT],
    ['moved', '2026-10-31 23:59:59'],
    ['moved', '2026-11-01 00:00:00'],
    ['kept', '2026-10-10 00:00:00'],
  ];
  const insertDownload = db.prepare(
    "INSERT INTO download (plugin_id, created_at, package_name, client_ip, device_id) VALUES (?, ?, ?, '127.0.0.1', 'device')",
  );
  for (const [pluginId, at] of downloads) {
    // 1000 downloads at each instant, so each is worth INR 12.
    for (let i = 0; i < 1000; i += 1) insertDownload.run(pluginId, at, FREE);
  }
  const insertOrder = db.prepare(
    `INSERT INTO purchase_order (package, amount, plugin_id, order_id, token, state, provider, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  insertOrder.run(FREE, 100, 'moved', 'before', 't1', 'google_play', '2026-10-05 00:00:00');
  insertOrder.run(FREE, 200, 'moved', 'at', 't2', 'google_play', TRANSFERRED_AT);
  insertOrder.run(FREE, 400, 'moved', 'after', 't3', 'google_play', '2026-10-20 00:00:00');
  insertOrder.run(FREE, 800, 'kept', 'other', 't4', 'google_play', '2026-10-20 00:00:00');
});

afterEach(() => {
  db.close();
  for (const [key, module] of cached) require.cache[key] = module;
  cached.clear();
});

const earnings = (userId) => calcEarnings.total(2026, 9, { id: userId }, new Map());

it('pays the old owner, who has no plugins left, for the month until the transfer', async () => {
  // Orders: 100 × 0.7. Downloads: 2000 before the instant it moved.
  await expect(calcEarnings.fromPaidPlugins(2026, 9, { id: 1 }, new Map())).resolves.toBe(70);
  await expect(calcEarnings.fromDownloads(2026, 9, { id: 1 })).resolves.toBe(24);
  await expect(earnings(1)).resolves.toBe(94);
});

it('pays the new owner from the instant of the transfer, never twice, and not the next month', async () => {
  // Orders: (200 + 400) × 0.7. Downloads: 2000 from the transfer to the end of October.
  await expect(calcEarnings.fromPaidPlugins(2026, 9, { id: 2 }, new Map())).resolves.toBe(420);
  await expect(calcEarnings.fromDownloads(2026, 9, { id: 2 })).resolves.toBe(24);
});

it('splits the month without losing anything and leaves other developers alone', async () => {
  const everything = 700 * 0.7 + 4 * 12;
  expect((await earnings(1)) + (await earnings(2))).toBe(everything);
  await expect(earnings(3)).resolves.toBe(800 * 0.7 + 12);
});

it('gives the new owner the whole month after the transfer month', async () => {
  await expect(calcEarnings.fromDownloads(2026, 10, { id: 2 })).resolves.toBe(12);
  await expect(calcEarnings.fromDownloads(2026, 10, { id: 1 })).resolves.toBe(0);
});
