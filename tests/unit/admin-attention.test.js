// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const { code } = transformSync(fs.readFileSync('client/pages/admin/attention.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});
let attention;
let root;
let answer;

beforeEach(() => {
  root = document.createElement('div');
  root.innerHTML = `<button data-tab="updates"></button><button data-tab="holds"></button><button data-tab="proLinks"></button>
    <button data-shortcut="updates"></button><button data-shortcut="menu"></button>`;
  const fetch = vi.fn(
    () =>
      new Promise((resolve) => {
        answer = (data) => resolve({ ok: true, json: async () => data });
      }),
  );
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, tag, fetch, console });
  attention = module.exports.default({ getRoot: () => root, signal: new AbortController().signal });
});

const badges = () =>
  Object.fromEntries(
    [...root.children].map((button) => [
      button.dataset.tab ? `tab ${button.dataset.tab}` : `shortcut ${button.dataset.shortcut}`,
      [...button.querySelectorAll('.tab-badge')].map(({ textContent }) => textContent.trim()).join(),
    ]),
  );

it('shows what is waiting on the tabs and on the shortcuts to them', async () => {
  const loading = attention.load();
  answer({ updates: 3, holds: 120 });
  await loading;
  expect(badges()).toEqual({ 'tab updates': '3', 'tab holds': '99+', 'tab proLinks': '', 'shortcut updates': '3', 'shortcut menu': '99+' });
});

it('adds up on the menu what waits in the tabs without a shortcut', async () => {
  const loading = attention.load();
  answer({ updates: 3, holds: 2, proLinks: 4 });
  await loading;
  expect(badges()).toMatchObject({ 'tab holds': '2', 'tab proLinks': '4', 'shortcut updates': '3', 'shortcut menu': '6' });
  attention.count('proLinks', 0);
  expect(badges()).toMatchObject({ 'tab proLinks': '', 'shortcut menu': '2' });
});

it('follows the tabs after items were reviewed', async () => {
  const loading = attention.load();
  answer({ updates: 3, holds: 0 });
  await loading;
  attention.count('updates', 2);
  expect(badges()).toMatchObject({ 'tab updates': '2', 'shortcut updates': '2' });
  attention.count('updates', 0);
  expect(Object.values(badges())).toEqual(['', '', '', '', '']);
});

it('prefers the number of a tab over an older answer', async () => {
  const loading = attention.load();
  attention.count('updates', 0);
  answer({ updates: 3, holds: 1 });
  await loading;
  expect(badges()).toMatchObject({ 'tab updates': '', 'shortcut updates': '', 'tab holds': '1' });
});
