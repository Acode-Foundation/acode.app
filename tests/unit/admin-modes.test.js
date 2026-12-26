// @vitest-environment jsdom

import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import createRefreshButton from '../../client/components/refreshButton';
import * as ui from '../../client/components/ui';
import * as empty from '../../client/components/ui/empty';
import * as skeleton from '../../client/components/ui/skeleton';
import * as extensions from '../../client/pages/admin/extensions';

const { code } = transformSync(fs.readFileSync('client/pages/admin/modes.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});
const csv = { regex: '^csv$', pluginIds: ['acode.csv'] };
const insights = { plugins: [{ id: 'acode.csv', name: 'CSV', status: 1 }] };
const response = (data) => ({ ok: true, json: async () => structuredClone(data) });
let lifecycle;
let Modes;
let root;
/** Answers that wait until the test sends them, by method. */
let waiting;
let hold;
let stored;

beforeEach(() => {
  lifecycle = new AbortController();
  stored = [csv];
  hold = new Set();
  waiting = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url, { method = 'GET', body } = {}) => {
      if (url.includes('insights')) return Promise.resolve(response(insights));
      if (method === 'PUT') stored = JSON.parse(body).modes;
      const answer = response(method === 'PUT' ? { modes: stored } : stored);
      const data = structuredClone(stored);
      if (!hold.has(method)) return Promise.resolve(answer);
      return new Promise((resolve) => {
        waiting.push(() => resolve(response(method === 'PUT' ? { modes: data } : data)));
      });
    }),
  );
  const Input = ({ type, label: _label, ...props }) => tag('label', {}, [tag('input', { type, ...props })]);
  const modules = {
    'components/dialogs/confirm': vi.fn(async () => true),
    'components/input': Input,
    'components/refreshButton': createRefreshButton,
    'components/ui/board': () => ({ root: document.createElement('div'), update: vi.fn(), showError: vi.fn() }),
    'components/ui/card': () => document.createElement('div'),
    'components/ui/empty': empty,
    'components/ui/skeleton': skeleton,
    './extensions': extensions,
    'components/ui': ui,
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name) => ({ __esModule: true, default: modules[name] || vi.fn(), ...modules[name] }),
    tag,
    window,
    console,
    fetch: (...args) => fetch(...args),
  });
  Element.prototype.scrollIntoView = vi.fn();
  Modes = module.exports.default;
});
afterEach(() => {
  lifecycle.abort();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const button = (text) => [...root.querySelectorAll('button')].find(({ textContent }) => textContent.trim() === text);
const names = () => [...root.querySelectorAll('.mode-card ul:first-of-type:not(.mode-plugins) li > span')].map(({ textContent }) => textContent);
const saveBar = () => root.querySelector('.mode-save-bar');
function mount() {
  root = Modes({ signal: lifecycle.signal });
  document.body.replaceChildren(root);
}
async function mountLoaded() {
  mount();
  await vi.waitFor(() => expect(root.refreshButton.disabled).toBe(false));
  expect(names()).toEqual(['csv']);
}
function addExtension(text) {
  const input = root.querySelector('input[name=mode-extension]');
  input.value = text;
  input.dispatchEvent(new Event('change'));
}

it('adds modes only once the saved ones are known', async () => {
  mount();
  expect(button('Add mode').disabled).toBe(true);
  await vi.waitFor(() => expect(button('Add mode').disabled).toBe(false));
  expect(names()).toEqual(['csv']);
});

it('keeps what was edited while saving, as changes that are not saved yet', async () => {
  await mountLoaded();
  addExtension('tsv');
  hold.add('PUT');
  button('Save changes').click();
  addExtension('psv');
  waiting.shift()();
  await vi.waitFor(() => expect(button('Save changes').disabled).toBe(false));
  expect(names()).toEqual(['csv', 'tsv', 'psv']);
  expect(saveBar().hidden).toBe(false);
  hold.clear();
  button('Save changes').click();
  await vi.waitFor(() => expect(saveBar().hidden).toBe(true));
  expect(stored[0].regex).toBe('^(csv|tsv|psv)$');
});

it('keeps edits and typed text when the modes are loaded again', async () => {
  await mountLoaded();
  hold.add('GET');
  addExtension('tsv');
  button('Save changes').click();
  // Saving loads the names of new plugins.
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  const input = root.querySelector('input[name=mode-extension]');
  input.value = 'ps';
  waiting.shift()();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('success'));
  expect(root.querySelector('input[name=mode-extension]')).toBe(input);
  expect(input.value).toBe('ps');
  expect(names()).toEqual(['csv', 'tsv']);
});

it('ignores modes that were read before the last save', async () => {
  await mountLoaded();
  hold.add('GET');
  root.refreshButton.click();
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  addExtension('tsv');
  button('Save changes').click();
  await vi.waitFor(() => expect(saveBar().hidden).toBe(true));
  hold.clear();
  waiting.shift()();
  await vi.waitFor(() => expect(root.refreshButton.dataset.state).toBe('success'));
  expect(names()).toEqual(['csv', 'tsv']);
  expect(saveBar().hidden).toBe(true);
});

it('goes back to the saved modes', async () => {
  await mountLoaded();
  addExtension('tsv');
  button('Discard').click();
  await vi.waitFor(() => expect(names()).toEqual(['csv']));
  expect(saveBar().hidden).toBe(true);
});

it('tests an extension in lower case, like the app', async () => {
  await mountLoaded();
  const input = root.querySelector('input[type=search]');
  input.value = 'Table.Csv';
  input.dispatchEvent(new Event('input'));
  expect(root.querySelector('.mode-test-result').textContent).toBe('1 mode matches');
});
