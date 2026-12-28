import fs from 'node:fs';
import vm from 'node:vm';
import Database from 'better-sqlite3';
import createLog from '../../server/lib/log';
import { recordEvent, summarizeEvents } from '../../server/lib/proEvents';

const NOW = new Date('2026-12-25T10:00:00Z');
let db;

beforeEach(() => {
  db = new Database(':memory:');
  loadEntity('proEventDay', { './entity': loadEntity('entity', { '../lib/db': db, '../lib/log': createLog }) });
});
afterEach(() => db.close());

const send = (event, source, { origin = 'https://localhost', platform = 'Android', now = NOW } = {}) =>
  recordEvent({ headers: { origin }, body: { event, source, platform } }, db, now);

it('keeps one daily total for each event, source and platform', () => {
  for (let i = 0; i < 3; i++) expect(send('view', 'ad')).toBe(true);
  send('view', 'ad', { platform: 'iOS' });
  send('view', 'ad', { platform: 'iOS', origin: 'acode://localhost' });
  send('tap', 'ad');
  expect(db.prepare('SELECT * FROM pro_event_day ORDER BY event DESC, platform').all()).toEqual([
    { day: '2026-12-25', event: 'view', source: 'ad', platform: 'Android', count: 3 },
    { day: '2026-12-25', event: 'view', source: 'ad', platform: 'iOS', count: 2 },
    { day: '2026-12-25', event: 'tap', source: 'ad', platform: 'Android', count: 1 },
  ]);
});

it.each([
  ['an unknown event', 'refund', 'ad'],
  ['an unknown source', 'view', "ad'; DROP TABLE pro_event_day; --"],
  ['a source that is not text', 'view', ['ad']],
  ['a website request', 'view', 'ad', { origin: 'https://acode.app' }],
  ['another site', 'view', 'ad', { origin: 'https://example.com' }],
  ['an unknown platform', 'view', 'ad', { platform: 'Windows' }],
])('refuses %s', (_label, event, source, options) => {
  expect(send(event, source, options)).toBe(false);
  expect(db.prepare('SELECT * FROM pro_event_day').all()).toEqual([]);
});

it('refuses a request without a body', () => {
  expect(recordEvent({ headers: { origin: 'https://localhost' } }, db, NOW)).toBe(false);
});

it('summarizes the last 30 days and all time', () => {
  send('view', 'ad', { now: new Date('2026-11-25T23:59:59Z') });
  send('view', 'settings', { now: new Date('2026-11-26T00:00:00Z') });
  send('view', 'ad');
  send('view', 'ad', { platform: 'iOS' });
  send('purchase', 'ad');
  const stats = summarizeEvents(db, NOW);
  expect(stats.total).toEqual({ view: 4, tap: 0, purchase: 1 });
  expect(stats.recent).toEqual({ view: 3, tap: 0, purchase: 1 });
  expect(stats.sources).toEqual([
    { name: 'ad', view: 2, tap: 0, purchase: 1 },
    { name: 'settings', view: 1, tap: 0, purchase: 0 },
  ]);
  expect(stats.platforms).toEqual([
    { name: 'Android', view: 2, tap: 0, purchase: 1 },
    { name: 'iOS', view: 1, tap: 0, purchase: 0 },
  ]);
  // Since the first event, for the charts.
  expect(stats.daily).toHaveLength(31);
  expect(stats.daily[0]).toEqual({ day: '2026-11-25', view: 1, tap: 0, purchase: 0 });
  expect(stats.daily[30]).toEqual({ day: '2026-12-25', view: 2, tap: 0, purchase: 1 });
});

it('returns zeros before anything is counted', () => {
  const stats = summarizeEvents(db, NOW);
  expect(stats.total).toEqual({ view: 0, tap: 0, purchase: 0 });
  expect(stats.sources).toEqual([]);
  expect(stats.daily).toHaveLength(30);
});

function loadEntity(filename, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(new URL(`../../server/entities/${filename}.js`, import.meta.url), 'utf8'), {
    module,
    console,
    require: (name) => dependencies[name],
  });
  return module.exports;
}
