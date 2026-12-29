// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Ref from 'html-tag-js/ref';
import * as ui from '../../client/components/ui';
import * as empty from '../../client/components/ui/empty';
import * as skeleton from '../../client/components/ui/skeleton';

const compile = (file, dependencies, globals = {}) => {
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  const require = (name) => {
    if (name.endsWith('.scss')) return {};
    if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
    return dependencies[name];
  };
  const context = { module, exports: module.exports, require, tag, document, navigator, Option, console, URLSearchParams, AbortController, Date };
  vm.runInNewContext(code, { ...context, setTimeout, clearTimeout, ...globals });
  return module.exports;
};
const flush = () => new Promise((resolve) => setTimeout(resolve));
const line = (id, more = {}) => ({
  id,
  key: `k${id}`,
  level: 'info',
  area: 'store',
  message: `Message ${id}`,
  details: '',
  stack: '',
  firstAt: 1000,
  lastAt: 1000,
  count: 1,
  ...more,
});
/** What the server has, newest first. */
let saved;
let fetch;
let live;
let abort;
let checkExpiry;
let root;
const answer = (url) => {
  const { before = Number.POSITIVE_INFINITY, after = 0, from = 0, level } = Object.fromEntries(new URL(url, 'http://x').searchParams);
  const found = saved.filter((entry) => entry.id < before && entry.id > after && entry.lastAt >= from && (!level || entry.level === level));
  return { lines: found.slice(0, 3), more: found.length > 3, newest: saved[0]?.id ?? 0, areas: ['console', 'store'] };
};
const queries = () => fetch.mock.calls.map(([url]) => decodeURIComponent(url.split('?')[1]));
const rows = () => [...root.querySelectorAll('.log-line')];
const texts = () => rows().map((row) => row.querySelector('.log-text strong').textContent);
const button = (label) => [...root.querySelectorAll('.ui-button')].find(({ textContent }) => textContent === label);
const push = async () => {
  live.onData({ newest: saved[0].id });
  await flush();
};

beforeEach(async () => {
  saved = [3, 2, 1].map((id) => line(id));
  fetch = vi.fn(async (url) => ({ ok: true, json: async () => structuredClone(answer(url)) }));
  abort = new AbortController();
  const { default: Logs } = compile(
    'client/pages/admin/logs.js',
    {
      'components/dialogs/alert': vi.fn(),
      'components/input': compile('client/components/input/index.js', { 'html-tag-js/reactive': (value) => value }),
      'components/refreshButton': ({ onRefresh }) => ({ button: document.createElement('button'), run: onRefresh }),
      'components/ui': ui,
      'components/ui/empty': empty,
      'components/ui/segments': compile('client/components/ui/segments.js', {}),
      'components/ui/skeleton': skeleton,
      'html-tag-js/ref': Ref,
      './live': (options) => {
        live = options;
      },
      './liveControls': compile('client/pages/admin/liveControls.js', { 'components/ui': ui }),
    },
    {
      fetch,
      clearInterval,
      setInterval: (check) => {
        checkExpiry = check;
      },
    },
  );
  root = Logs({ signal: abort.signal });
  document.body.replaceChildren(root);
  await flush();
});
afterEach(() => vi.restoreAllMocks());

it('shows log text as text, with its level, count and stack', async () => {
  const text = '<img src=x onerror=alert(1)>';
  saved = [line(4, { level: 'error', message: text, details: `error="${text}"`, stack: `    at ${text}`, count: 12, firstAt: 0 }), ...saved];
  await push();
  expect(root.querySelector('img')).toBeNull();
  const [row] = rows();
  expect(row.querySelector('.ui-badge').dataset.tone).toBe('bad');
  expect([...row.querySelector('.log-text').children].map(({ textContent }) => textContent)).toEqual([text, `error="${text}"`]);
  expect(row.querySelector('.log-count').textContent).toBe('12×');
  expect(row.querySelector('code').textContent).toContain(text);
  // Closed until it is opened.
  expect(row.open).toBe(false);
  expect(rows()[1].querySelector('.log-count, code')).toBeNull();
});

it('loads older lines after the last one', async () => {
  saved = [5, 4, 3, 2, 1].map((id) => line(id));
  root.querySelector('[data-value=info]').click();
  await flush();
  expect(texts()).toEqual(['Message 5', 'Message 4', 'Message 3']);
  button('Load older').click();
  await flush();
  expect(queries().at(-1)).toBe('level=info&before=3');
  expect(texts()).toHaveLength(5);
  expect(button('Load older').hidden).toBe(true);
});

it('adds new lines without touching the others, and moves one that came again to the top', async () => {
  const [, second, third] = rows();
  third.open = true;
  const [, , last] = saved;
  saved = [{ ...last, id: 5, count: 2 }, line(4), saved[0], saved[1]];
  await push();
  expect(queries().at(-1)).toBe('after=3');
  expect(texts()).toEqual(['Message 1', 'Message 4', 'Message 3', 'Message 2']);
  expect(rows()[3]).toBe(second);
  expect(rows()[0].open).toBe(true);
  // Nothing new, so nothing is loaded.
  const { length } = fetch.mock.calls;
  await push();
  expect(fetch).toHaveBeenCalledTimes(length);
});

it('starts again when too much is new', async () => {
  saved = [9, 8, 7, 6, 5, ...[3, 2, 1]].map((id) => line(id));
  await push();
  expect(texts()).toEqual(['Message 9', 'Message 8', 'Message 7']);
  expect(button('Load older').hidden).toBe(false);
});

it('updates only while it is on screen, not paused and not about the past', async () => {
  expect(live.topic).toBe('logs');
  expect(live.isActive()).toBe(true);
  button('Pause').click();
  expect(live.isActive()).toBe(false);
  expect(root.querySelector('.live-status').textContent).toBe('Paused');
  saved.unshift(line(4));
  button('Resume').click();
  await flush();
  expect(texts()[0]).toBe('Message 4');
  const until = root.querySelector('input[type=datetime-local]');
  until.value = '2026-12-29T10:00';
  until.onchange({ target: until });
  await vi.waitFor(() => expect(queries()).toHaveLength(3));
  expect(queries().at(-1)).toBe(`to=${new Date('2026-12-29T10:00').getTime()}`);
  expect(live.isActive()).toBe(false);
  root.remove();
  expect(live.isActive()).toBe(false);
});

it('filters by area, period and text', async () => {
  const [area, period] = root.querySelectorAll('select');
  expect([...area.options].map(({ value }) => value)).toEqual(['', 'console', 'store']);
  area.value = 'store';
  area.onchange({ target: area });
  period.value = '24';
  period.onchange({ target: period });
  const search = root.querySelector('input[type=search]');
  search.value = ' a&b ';
  search.oninput({ target: search });
  await vi.waitFor(() => expect(queries().at(-1)).toMatch(/^area=store&text=a&b&from=\d+$/));
});

it('says so when nothing is found or it could not be loaded, and keeps what it has', async () => {
  saved = [];
  root.querySelector('[data-value=error]').click();
  await flush();
  expect(root.querySelector('.empty-state').textContent).toContain('No lines');
  saved = [line(8, { level: 'warn' })];
  root.querySelector('[data-value=warn]').click();
  await flush();
  expect(root.querySelector('.empty-state')).toBeNull();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  saved.unshift(line(9, { level: 'warn' }));
  await push();
  expect(root.querySelector('.notice').hidden).toBe(false);
  expect(texts()).toEqual(['Message 8']);
});

it('gets a line that came during a request', async () => {
  root.querySelector('[data-value=info]').click();
  saved.unshift(line(4));
  live.onData({ newest: 4 });
  await flush();
  expect(texts()[0]).toBe('Message 4');
});

it('never mixes lines of two filters', async () => {
  saved = [6, 5, 4, 3, 2, 1].map((id) => line(id, { level: id > 4 ? 'error' : 'info' }));
  await push();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // Not while the new ones are loading.
  root.querySelector('[data-value=error]').click();
  expect(button('Load older').disabled).toBe(true);
  await flush();
  expect(texts()).toEqual(['Message 6', 'Message 5']);
  expect(button('Load older').disabled).toBe(false);
  // Nor after they could not be loaded.
  fetch.mockResolvedValueOnce({ ok: false, status: 502 });
  root.querySelector('[data-value=info]').click();
  await flush();
  saved.unshift(line(7));
  await push();
  expect(texts()).toEqual([]);
  expect(root.querySelector('.notice').hidden).toBe(false);
});

it('forgets what was asked before the search changed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let respond;
  fetch.mockImplementationOnce((_url, { signal }) => {
    return new Promise((resolve, reject) => {
      respond = () => resolve({ ok: true, json: async () => answer('/?') });
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  });
  root.querySelector('[data-value=info]').click();
  const search = root.querySelector('input[type=search]');
  search.value = 'zzz';
  search.oninput({ target: search });
  respond();
  await flush();
  expect(button('Load older').disabled).toBe(true);
  fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  await vi.waitFor(() => expect(root.querySelector('.notice').hidden).toBe(false));
  saved.unshift(line(4));
  await push();
  expect(texts()).toEqual([]);
});

it('says again that nothing was found when a refresh of that fails', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  saved = [];
  root.querySelector('[data-value=error]').click();
  await flush();
  fetch.mockResolvedValueOnce({ ok: false, status: 500 });
  button('Pause').click();
  button('Resume').click();
  await flush();
  expect(root.querySelector('.skeleton')).toBeNull();
  expect(root.querySelector('.empty-state')).not.toBeNull();
});

it('goes on after the ids started again', async () => {
  live.onData({ newest: 5000 });
  await flush();
  await flush();
  const { length } = fetch.mock.calls;
  await flush();
  expect(fetch).toHaveBeenCalledTimes(length);
  saved.unshift(line(4));
  await push();
  expect(texts()[0]).toBe('Message 4');
});

it('loads the list again when the ids are lower than before', async () => {
  saved = [6, 5, 4].map((id) => line(id));
  await push();
  saved = [line(1, { key: 'new', message: 'After the restart' })];
  await push();
  expect(texts()).toEqual(['After the restart']);
  const { length } = fetch.mock.calls;
  await push();
  expect(fetch).toHaveBeenCalledTimes(length);
  saved.unshift(line(2));
  await push();
  expect(texts()).toEqual(['Message 2', 'After the restart']);
});

it('removes lines that became too old for the period, also when nothing new comes', async () => {
  const hour = 3600000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(100 * hour);
  saved = [4, 3, 2, 1].map((id) => line(id, { lastAt: (96 + id) * hour }));
  checkExpiry();
  expect(texts()).toHaveLength(3);
  const period = root.querySelectorAll('select')[1];
  period.value = '24';
  period.onchange({ target: period });
  await flush();
  now.mockReturnValue(123.5 * hour);
  button('Pause').click();
  checkExpiry();
  expect(texts()).toEqual(['Message 4', 'Message 3', 'Message 2']);
  button('Resume').click();
  await flush();
  checkExpiry();
  expect(texts()).toEqual(['Message 4']);
  now.mockReturnValue(125 * hour);
  checkExpiry();
  expect(texts()).toEqual([]);
  expect(root.querySelector('.empty-state').textContent).toContain('No lines');
});

it('still finds older lines after one that was saved late became too old', async () => {
  const hour = 3600000;
  const now = vi.spyOn(Date, 'now').mockReturnValue(100 * hour);
  // The latest line was logged before the others.
  saved = [7, 6, 5, 4, 3, 2, 1].map((id) => line(id, { lastAt: (id === 7 ? 80 : 90) * hour }));
  const period = root.querySelectorAll('select')[1];
  period.value = '24';
  period.onchange({ target: period });
  await flush();
  expect(texts()).toEqual(['Message 7', 'Message 6', 'Message 5']);
  now.mockReturnValue(105 * hour);
  checkExpiry();
  expect(texts()).toEqual(['Message 6', 'Message 5']);
  button('Load older').click();
  await flush();
  expect(texts()).toEqual(['Message 6', 'Message 5', 'Message 4', 'Message 3', 'Message 2']);
  // Also when nothing is left of what was loaded.
  for (const entry of saved) entry.lastAt = (entry.id === 1 ? 110 : 90) * hour;
  now.mockReturnValue(115 * hour);
  checkExpiry();
  await flush();
  expect(texts()).toEqual(['Message 1']);
});
