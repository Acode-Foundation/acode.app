// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';
import { emptyState } from '../../client/components/ui/empty';
import { formatBytes, formatDuration } from '../../client/pages/admin/trafficFormat';

const compile = (file, dependencies, globals = {}) => {
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  const require = (name) => {
    if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
    return dependencies[name];
  };
  vm.runInNewContext(code, { module, exports: module.exports, require, tag, document, console: { error: vi.fn() }, Date, ...globals });
  return module.exports;
};

const DAY = 86400000;
const answer = () => ({
  accounts: { pro: 40, syncing: 10, withoutPro: 1, deleted: 2, changed: { day: 3, week: 7, month: 9 } },
  storage: {
    copies: { count: 11, bytes: 3000, largest: 900 },
    versions: { count: 20, bytes: 8000, largest: 900 },
    used: 16000,
    nearLimit: 1,
    limits: { copy: 1000, versions: 20 },
  },
  largest: [{ id: 5, name: '<img src=x>', bytes: 2000, versions: 4 }],
  health: {
    daily: [{ day: '2026-12-25', saves: 1, checks: 2 }],
    lastDay: { requests: 50, errors: 2 },
    problems: [{ status: 500, reason: '<b>Broken</b>', day: 2, month: 3 }],
    uptime: { since: Date.now() - 10 * DAY, share: 0.99999, down: 120000, count: 1, outages: [{ start: Date.now() - DAY, duration: 120000 }] },
  },
  system: { database: 160000, disk: { free: 4e9, total: 1e11 } },
});

let items;
let showError;
let response;

async function open() {
  items = {};
  showError = vi.fn();
  let load;
  const root = document.createElement('div');
  const board = {
    root,
    showError,
    update: (list) => {
      items = Object.fromEntries(list.map((item) => [item.id, item.node || item.chart]));
    },
  };
  const { default: Sync } = compile(
    'client/pages/admin/sync.js',
    {
      'components/refreshButton': ({ onRefresh }) => {
        load = onRefresh;
        return { button: document.createElement('button'), run: () => {} };
      },
      'components/ui': ui,
      'components/ui/board': Object.assign(() => board, {
        default: () => board,
        barList: ({ title, rows }) => {
          const list = document.createElement('ul');
          list.title = title;
          for (const { name, text, note } of rows) {
            const row = document.createElement('li');
            row.append(name, ` ${text} (${note})`);
            list.append(row);
          }
          return list;
        },
      }),
      'components/ui/card': ({ title, value, text, note, tone }) => {
        const card = document.createElement('div');
        card.textContent = `${title}: ${text ?? value} – ${note}`;
        if (tone) card.dataset.tone = tone;
        return card;
      },
      'components/ui/charts': { dailyCountConfig: (rows) => rows },
      'components/ui/empty': { emptyState },
      'components/ui/skeleton': { BOARDS: {} },
      './trafficFormat': { formatBytes, formatDuration },
    },
    { fetch: async () => response },
  );
  Sync({ signal: new AbortController().signal });
  return load();
}

it('shows usage, storage and health, and marks what needs attention', async () => {
  response = { ok: true, json: async () => answer() };
  expect(await open()).toBe(true);
  expect(items.accounts.textContent).toBe('Accounts syncing: 10 – 25% of 40 Pro accounts');
  expect(items.used.textContent).toBe('Space used by sync: 16 KB – 10% of the database');
  expect([items.disk.dataset.tone, items.errors.dataset.tone]).toEqual(['bad', 'bad']);
  // Never rounded up to 100% after a downtime.
  expect(items.uptime.textContent).toBe('Server uptime: 99.99% – Down 1 time, 2 min in 10 days');
  expect(items['saves-daily'].config()).toEqual([{ day: '2026-12-25', count: 1 }]);
  expect(items.storage.textContent).toContain('900 B (90% of the limit)');
  expect(items.downtime.textContent).toContain('2 min');
});

it('shows names and reasons as text', async () => {
  response = { ok: true, json: async () => answer() };
  await open();
  expect(items.largest.textContent).toContain('<img src=x>');
  expect(items.problems.textContent).toContain('<b>Broken</b>');
  expect(items.problems.querySelector('.ui-badge').dataset.tone).toBe('bad');
  expect(items.problems.querySelector('b')).toBeNull();
});

it('still shows the storage without the traffic history, and an error if nothing loads', async () => {
  response = { ok: true, json: async () => ({ ...answer(), health: null }) };
  await open();
  expect(items.errors.textContent).toBe('Sync server errors: — – Traffic history unavailable');
  expect(items.errors.dataset.tone).toBeUndefined();
  expect(Object.keys(items)).toEqual(['accounts', 'changed', 'used', 'disk', 'errors', 'uptime', 'storage', 'largest']);

  response = { ok: false, status: 500 };
  expect(await open()).toBe(false);
  expect(showError).toHaveBeenCalledOnce();
});
