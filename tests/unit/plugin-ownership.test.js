import fs from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';

let db;
let ownership;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE plugin_transfer (id INTEGER PRIMARY KEY, plugin_id TEXT, from_user_id INTEGER, to_user_id INTEGER, created_at TEXT);
    CREATE TABLE plugin (id TEXT PRIMARY KEY, user_id INTEGER, created_at TEXT)`);
  const module = { exports: {} };
  const dependencies = { './db': db, '../entities/pluginTransfer': {} };
  vm.runInNewContext(fs.readFileSync(new URL('../../server/lib/pluginOwnership.js', import.meta.url), 'utf8'), {
    module,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  ownership = module.exports;
});

afterEach(() => db.close());

const transfer = (pluginId, from, to, at) =>
  db.prepare('INSERT INTO plugin_transfer (plugin_id, from_user_id, to_user_id, created_at) VALUES (?, ?, ?, ?)').run(pluginId, from, to, at);
const OCTOBER = ['2026-10-01', '2026-11-01'];

it('counts plugins that never changed hands for the whole month', () => {
  expect(ownership.periods(7, ['a', 'b'], ...OCTOBER)).toEqual({ whole: ['a', 'b'], partial: [] });
});

it('splits a month at a transfer between the old and the new owner', () => {
  transfer('a', 7, 8, '2026-10-15 09:30:00');
  expect(ownership.periods(7, [], ...OCTOBER)).toEqual({ whole: [], partial: [{ pluginId: 'a', from: '2026-10-01', to: '2026-10-15 09:30:00' }] });
  expect(ownership.periods(8, ['a'], ...OCTOBER)).toEqual({ whole: [], partial: [{ pluginId: 'a', from: '2026-10-15 09:30:00', to: '2026-11-01' }] });
});

it('keeps earlier months with the previous owner after a later transfer', () => {
  transfer('a', 7, 8, '2026-11-20 00:00:00');
  expect(ownership.periods(7, [], ...OCTOBER)).toEqual({ whole: ['a'], partial: [] });
  expect(ownership.periods(8, ['a'], ...OCTOBER)).toEqual({ whole: [], partial: [] });
});

it('follows a plugin that is transferred away and back', () => {
  transfer('a', 7, 8, '2026-10-10 00:00:00');
  transfer('a', 8, 7, '2026-10-20 00:00:00');
  expect(ownership.periods(7, ['a'], ...OCTOBER).partial).toEqual([
    { pluginId: 'a', from: '2026-10-01', to: '2026-10-10 00:00:00' },
    { pluginId: 'a', from: '2026-10-20 00:00:00', to: '2026-11-01' },
  ]);
  expect(ownership.periods(8, [], ...OCTOBER).partial).toEqual([{ pluginId: 'a', from: '2026-10-10 00:00:00', to: '2026-10-20 00:00:00' }]);
});

it('ignores the transfers of plugins between other developers', () => {
  transfer('b', 8, 9, '2026-10-10 00:00:00');
  expect(ownership.periods(7, ['a'], ...OCTOBER)).toEqual({ whole: ['a'], partial: [] });
});

describe('a hard-deleted plugin whose id is published again', () => {
  const plugin = (id, userId, createdAt) => db.prepare('INSERT INTO plugin (id, user_id, created_at) VALUES (?, ?, ?)').run(id, userId, createdAt);

  it('gives the last recipient of the deleted plugin nothing of the new one', () => {
    transfer('a', 7, 8, '2026-09-10 00:00:00');
    plugin('a', 9, '2026-10-12 00:00:00');
    expect(ownership.periods(8, [], ...OCTOBER)).toEqual({ whole: [], partial: [{ pluginId: 'a', from: '2026-10-01', to: '2026-10-12 00:00:00' }] });
    expect(ownership.periods(8, [], '2026-11-01', '2026-12-01')).toEqual({ whole: [], partial: [] });
  });

  it('counts the new plugin for its owner from when it was created, even when they were in the old history', () => {
    transfer('a', 7, 8, '2026-09-10 00:00:00');
    plugin('a', 7, '2026-10-12 00:00:00');
    expect(ownership.periods(7, ['a'], ...OCTOBER)).toEqual({
      whole: [],
      partial: [{ pluginId: 'a', from: '2026-10-12 00:00:00', to: '2026-11-01' }],
    });
  });

  it('follows transfers of the new plugin from its first owner', () => {
    transfer('a', 7, 8, '2026-09-10 00:00:00');
    plugin('a', 10, '2026-10-05 00:00:00');
    transfer('a', 9, 10, '2026-10-20 00:00:00');
    expect(ownership.periods(9, [], ...OCTOBER).partial).toEqual([{ pluginId: 'a', from: '2026-10-05 00:00:00', to: '2026-10-20 00:00:00' }]);
    expect(ownership.periods(8, [], ...OCTOBER).partial).toEqual([{ pluginId: 'a', from: '2026-10-01', to: '2026-10-05 00:00:00' }]);
  });
});

describe('ownerAt', () => {
  const row = { user_id: 9, created_at: '2026-01-01 00:00:00' };

  it('is the current owner when the plugin never changed hands', () => {
    expect(ownership.ownerAt('a', '2026-10-10 00:00:00', row)).toBe(9);
  });

  it('is the owner before the first transfer, and the recipient from the transfer on', () => {
    transfer('a', 7, 8, '2026-10-15 09:30:00');
    transfer('a', 8, 9, '2026-11-02 00:00:00');
    expect(ownership.ownerAt('a', '2026-10-15 09:29:59', row)).toBe(7);
    expect(ownership.ownerAt('a', '2026-10-15 09:30:00', row)).toBe(8);
    expect(ownership.ownerAt('a', '2026-11-05 00:00:00', row)).toBe(9);
  });

  it('knows no owner before the plugin now under this id was created', () => {
    expect(ownership.ownerAt('a', '2025-12-31 23:59:59', row)).toBeNull();
  });

  it('ignores transfers of a deleted plugin that used the same id', () => {
    transfer('a', 7, 8, '2025-06-01 00:00:00');
    expect(ownership.ownerAt('a', '2026-10-10 00:00:00', row)).toBe(9);
  });
});
