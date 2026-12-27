// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const { code } = transformSync(fs.readFileSync('client/components/pluginStatus.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});

/** Opens the dialog of a pending plugin as an admin, chooses `status` and applies it. */
async function changeStatus(status, answer) {
  const fetch = vi.fn(async () => answer);
  const dependencies = {
    './pluginStatus.scss': {},
    'components/input': () => Object.assign(tag('div'), { value: 'Broken' }),
    'lib/glass': { refract: vi.fn() },
    'lib/helpers': { capitalize: (text) => text, getLoggedInUser: async () => ({ isAdmin: true }) },
    'lib/Router': { on: vi.fn(), off: vi.fn() },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    document,
    fetch,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  // Missing in jsdom.
  Object.assign(HTMLDialogElement.prototype, { showModal: vi.fn(), close: vi.fn() });
  document.body.replaceChildren(
    await module.exports.default({ status: 'pending', id: 'test.plugin', version: '1.2.0', createdAt: '2026-01-01 00:00:00', name: 'Test' }),
  );
  document.querySelector('button').click();
  const dialog = document.querySelector('dialog');
  const choice = dialog.querySelector(`input[value=${status}]`);
  choice.checked = true;
  choice.dispatchEvent(new Event('change'));
  dialog.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(dialog.getAttribute('aria-busy')).toBeNull());
  return { dialog, body: JSON.parse(fetch.mock.calls[0][1].body) };
}

it('names the version, and sends the plugin as it is shown with an approval', async () => {
  const { dialog, body } = await changeStatus('approve', { ok: true, json: async () => ({}) });
  expect(dialog.querySelector('.plugin-status-name').textContent).toBe('Test v1.2.0');
  expect(body).toEqual({
    id: 'test.plugin',
    status: 'approve',
    shown: { version: '1.2.0', status_text: 'pending', created_at: '2026-01-01 00:00:00' },
  });
});

it('sends the reason and the plugin as it is shown with a rejection', async () => {
  const { body } = await changeStatus('reject', { ok: true, json: async () => ({}) });
  expect(body).toMatchObject({ status: 'reject', reason: 'Broken', shown: { status_text: 'pending' } });
});

it('explains why the server refused, and keeps the status', async () => {
  const error = 'This plugin has changed since you opened the page.';
  const { dialog } = await changeStatus('approve', { ok: false, json: async () => ({ error }) });
  expect(dialog.querySelector('.plugin-status-error').textContent).toBe(error);
  expect(document.querySelector('.status-indicator').textContent).toBe('pending');
});
