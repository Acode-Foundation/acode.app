import fs from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';

let db;
let ownership;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('CREATE TABLE plugin_transfer (id INTEGER PRIMARY KEY, plugin_id TEXT, from_user_id INTEGER, to_user_id INTEGER, created_at TEXT)');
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
