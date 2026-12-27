// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import JSZip from 'jszip';
import { withAccountRedirect as withRedirect } from '../../client/lib/appSource';

const { code } = transformSync(fs.readFileSync('client/pages/publishPlugin/index.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});

const UPDATE = { mode: 'update', id: 'test.plugin' };

/** Opens the page as `user`. `plugin` is the one that is updated, as the server has it. */
async function openPage(props, { user = { id: 2, name: 'Dev' }, plugin = {} } = {}) {
  const alert = vi.fn();
  const loadUrl = vi.fn();
  const inputs = {};
  let onloadend;
  const dependencies = {
    './style.scss': {},
    jszip: JSZip,
    'html-tag-js/reactive': Reactive,
    'html-tag-js/ref': Ref,
    'components/ajaxForm': (props, children) => {
      ({ onloadend } = props);
      return tag('form', { children });
    },
    'components/dialogs/alert': alert,
    'components/input': ({ name, value, inputRef, onchange }) => {
      inputs[name] = Object.assign(document.createElement(name === 'changelogs' ? 'textarea' : 'input'), { value, onchange });
      if (inputRef) inputRef.el = inputs[name];
      return inputs[name];
    },
    'lib/helpers': { capitalize: (text) => text, getLoggedInUser: async () => user, showLoading() {}, hideLoading: vi.fn(), withRedirect },
    'lib/Router': { loadUrl },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    document,
    location,
    console: { error() {} },
    FileReader,
    fetch: async () => ({ json: async () => ({ id: 'test.plugin', name: 'Test', version: '1.0.0', ...plugin }) }),
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  const root = await module.exports.default(props);
  return { root, inputs, alert, loadUrl, hideLoading: dependencies['lib/helpers'].hideLoading, onloadend: (data) => onloadend(data) };
}

/** Answers an upload with `data`, for an update unless other `props` are given, and returns what the page showed and opened. */
async function answerUpload(data, props = UPDATE) {
  const { onloadend, alert, loadUrl } = await openPage(props);
  onloadend(data);
  return { title: alert.mock.calls[0][0], text: alert.mock.calls[0][1], opened: loadUrl.mock.calls[0][0] };
}

it('opens the scan of an update that the security scan held', async () => {
  const result = await answerUpload({ message: 'Held', review: true, reasons: ['New High: webhook'] });
  expect(result).toEqual({ title: 'Submitted for review', text: 'Held', opened: '/plugin/test.plugin/security' });
});

it('opens the plugin, which shows its status, if the plugin itself is not approved yet', async () => {
  const result = await answerUpload({ message: 'Waits for an admin', review: true });
  expect(result).toEqual({ title: 'Not public yet', text: 'Waits for an admin', opened: '/plugin/test.plugin' });
});

it('does not call a new plugin published', async () => {
  const result = await answerUpload({ message: 'Waits for an admin', review: true }, {});
  expect(result).toMatchObject({ title: 'Not public yet', text: 'Waits for an admin' });
});

it.each([true, undefined])('shows a warning of the server (review: %s)', async (review) => {
  const result = await answerUpload({ message: 'Saved.', review, warning: 'The price is not on Google Play.' });
  expect(result.text).toMatch(/\. The price is not on Google Play\.$/);
});

it('reports success for an update that is live', async () => {
  const result = await answerUpload({ message: 'Plugin updated successfully' });
  expect(result).toMatchObject({ title: 'Success', opened: '/plugin/test.plugin' });
});

/** Selects a zip on the page, and returns what the page shows about it. */
async function selectZip(manifest, files = {}, options = {}) {
  const page = await openPage(options.props ?? UPDATE, options);
  const zip = new JSZip();
  zip.file('plugin.json', JSON.stringify({ id: 'test.plugin', name: 'Test', version: '1.1.0', ...manifest }));
  zip.file('icon.png', 'icon');
  for (const [name, text] of Object.entries(files)) zip.file(name, text);
  const file = new File([await zip.generateAsync({ type: 'uint8array' })], 'plugin.zip');
  page.inputs.plugin.onchange.call({ files: [file] });
  await vi.waitFor(() => expect(page.hideLoading).toHaveBeenCalled());
  const rows = [...page.root.querySelectorAll('tr')].map((row) => [row.querySelector('th').textContent, row.querySelector('td').textContent.trim()]);
  return { ...page, ...Object.fromEntries(rows), changelogs: page.inputs.changelogs.value, error: page.root.querySelector('.error').textContent };
}

it.each([
  ['the file that plugin.json names', { changelogs: 'docs/CHANGELOG.md' }, { 'docs/CHANGELOG.md': 'New', 'changelogs.md': 'Other' }, 'New'],
  ['the usual file if the named one is missing', { changelogs: 'CHANGELOG.md' }, { 'changelogs.md': 'New' }, 'New'],
  ['the usual file', {}, { 'changelog.md': 'New' }, 'New'],
  ['the old text if the zip has none', { changelogs: 'CHANGELOG.md' }, {}, 'Old'],
])('fills in the changelog from %s', async (_case, manifest, files, expected) => {
  expect((await selectZip(manifest, files, { plugin: { changelogs: 'Old' } })).changelogs).toBe(expected);
});

it('accepts an update whose id has capital letters, and opens the plugin by the id that is stored', async () => {
  const page = await selectZip({ id: 'Test.Plugin' });
  expect(page).toMatchObject({ error: '', ID: 'test.plugin' });
  page.onloadend({ message: 'Plugin updated successfully' });
  expect(page.loadUrl).toHaveBeenCalledWith('/plugin/test.plugin');
  expect((await selectZip({ id: 'other.plugin' })).error).toMatch(/not same as previous/);
});

it.each([
  ['the price that stays if plugin.json has none', {}, UPDATE, '₹100 (unchanged)'],
  ['a new price', { price: 200 }, UPDATE, '₹200'],
  ['that a price of 0 makes it free', { price: 0 }, UPDATE, 'Free'],
  ['that a new plugin without a price is free', {}, {}, 'Free'],
])('shows %s', async (_case, manifest, props, expected) => {
  expect((await selectZip(manifest, {}, { props, plugin: { price: 100 } })).Price).toBe(expected);
});

it('shows the oldest version of the app that stays if plugin.json has none', async () => {
  const plugin = { min_version_code: 290 };
  expect((await selectZip({}, {}, { plugin }))['Min Version Code']).toBe('290');
  expect((await selectZip({ minVersionCode: 954 }, {}, { plugin }))['Min Version Code']).toBe('954');
});

it('comes back to the same update after signing in', async () => {
  history.replaceState(null, '', '/publish?mode=update&id=test.plugin');
  const { loadUrl } = await openPage(UPDATE, { user: null });
  const login = new URL(loadUrl.mock.calls[0][0], location.href);
  expect(login.pathname).toBe('/login');
  expect(login.searchParams.get('redirect')).toBe('/publish?mode=update&id=test.plugin');
});
