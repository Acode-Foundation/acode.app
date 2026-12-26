// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';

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
  vm.runInNewContext(code, { module, exports: module.exports, require, tag, document, console, URLSearchParams, AbortController, Date, ...globals });
  return module.exports;
};
const example = { time: 1000, method: 'GET', path: '/api/<img src=x>', client: 'Android app', country: 'IN', duration: 12 };
const row = { status: 404, route: 'GET /api/plugin/:id', reason: 'Not found', count: 3, lastAt: 1000, examples: [example] };
const textOf = (failure) => [...failure.querySelector('.failure-text').children].map(({ textContent }) => textContent);
const flush = () => new Promise((resolve) => setTimeout(resolve));
let fetch;
let answer;
let abort;
let panel;

beforeEach(() => {
  answer = { failures: [row], more: false };
  fetch = vi.fn(async () => ({ ok: true, json: async () => structuredClone(answer) }));
  abort = new AbortController();
  const { default: FailedRequests } = compile(
    'client/pages/admin/failedRequests.js',
    {
      'lib/relativeTime': { since: () => 'a minute ago' },
      'components/ui/segments': compile('client/components/ui/segments.js', {}),
      './trafficFormat': { formatDuration: (ms) => `${ms} ms` },
      'components/ui': ui,
    },
    { fetch },
  );
  panel = FailedRequests({ signal: abort.signal });
  document.body.replaceChildren(panel);
});

it('shows the reason, the request and what was logged, as text', async () => {
  answer.failures.unshift({
    ...row,
    status: 500,
    route: 'API: refused or not found',
    reason: 'Broken',
    examples: [{ ...example, detail: 'Error: <b>No price</b>' }],
  });
  await panel.load('24h');
  await flush();
  expect(fetch.mock.calls[0][0]).toBe('/api/admin/failed-requests?range=24h&kind=all');
  const [server, refused] = panel.querySelectorAll('[data-failure]');
  expect(server.querySelector('.ui-badge').dataset.tone).toBe('bad');
  // The route is only a group, so the path is shown.
  expect(textOf(server)).toEqual(['Broken', 'GET /api/<img src=x>']);
  expect(server.querySelector('.failure-detail').textContent).toBe('Error: <b>No price</b>');
  expect(textOf(refused)).toEqual(['Not found', 'GET /api/plugin/:id']);
  expect(panel.querySelector('img, b')).toBeNull();
});

it('updates at most every 30 seconds, but at once for another period or kind', async () => {
  await panel.load('live');
  await panel.load('live');
  expect(fetch).toHaveBeenCalledTimes(1);
  await panel.load('7d');
  panel.querySelector('[data-value=server]').click();
  await flush();
  expect(fetch.mock.calls.slice(1).map(([url]) => url.split('?')[1])).toEqual(['range=7d&kind=all', 'range=7d&kind=server']);
});

it('keeps opened failures open, and shows long lists in parts', async () => {
  await panel.load('1h');
  panel.querySelector('details').open = true;
  await flush();
  answer.failures = Array.from({ length: 20 }, (_, i) => (i ? { ...row, reason: `Reason ${i}` } : { ...row, count: 9 }));
  await panel.load('1h', true);
  expect(panel.querySelectorAll('[data-failure]')).toHaveLength(15);
  expect(panel.querySelector('details').open).toBe(true);
  [...panel.querySelectorAll('.ui-button')].find(({ textContent }) => textContent === 'Show all 20').click();
  expect(panel.querySelectorAll('[data-failure]')).toHaveLength(20);
});

it('says so when there are no failures or they could not be loaded', async () => {
  answer.failures = [];
  await panel.load('1h');
  expect(panel.textContent).toContain('No failed requests in this period');
  expect(panel.querySelector('.notice').hidden).toBe(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  await panel.load('1h', true);
  expect(panel.querySelector('.notice').hidden).toBe(false);
});
