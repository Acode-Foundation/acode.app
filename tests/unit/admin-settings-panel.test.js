// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Ref from 'html-tag-js/ref';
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
  vm.runInNewContext(code, { module, exports: module.exports, require, tag, document, console: { error: vi.fn() }, setTimeout, ...globals });
  return module.exports;
};

const insights = () => ({
  payouts: { due: { amount: 40000, developers: 2 }, waiting: { amount: 90000, developers: 7 }, paypal: 1 },
});

async function open(answer) {
  let load;
  const input = document.createElement('input');
  const root = compile(
    'client/pages/admin/settings.js',
    {
      'components/dialogs/alert': vi.fn(),
      'components/input': ({ inputRef }) => {
        inputRef.el = input;
        return input;
      },
      'components/refreshButton': ({ onRefresh }) => {
        load = onRefresh;
        return { button: document.createElement('button'), run: () => {} };
      },
      'components/ui': ui,
      'html-tag-js/ref': Ref,
      'lib/formatNumber': { formatRupees: String },
    },
    {
      fetch: async (url) =>
        url.endsWith('/config') ? { ok: true, json: async () => ({}) } : { ok: Boolean(answer), status: 500, json: async () => answer },
    },
  ).default({ signal: new AbortController().signal });
  return { root, loaded: await load() };
}

const notes = (root) => [...root.querySelectorAll('.panel-note')].map((note) => note.textContent);

it('has the settings of the app only, without numbers of other tabs or of the server', async () => {
  const { root, loaded } = await open(insights());
  expect(loaded).toBe(true);
  expect([...root.querySelectorAll('.panel')].map((panel) => panel.querySelector('h3').textContent)).toEqual([
    'Acode Pro price',
    'Minimum payout',
    'PayPal payouts',
  ]);
  expect(root.querySelector('.ui-card, .board')).toBeNull();
});

it('says below a setting whom it concerns, and leaves that out if it can not be loaded', async () => {
  const { root } = await open(insights());
  expect(notes(root)).toEqual(
    expect.arrayContaining(['2 developers of 7 with a balance reach it now.', '1 developer chose PayPal as the way to be paid.']),
  );
  // The settings themselves still work, and the refresh button says that something failed.
  const failed = await open(null);
  expect(failed.loaded).toBe(false);
  expect(notes(failed.root).join('')).toBe('');
  expect(failed.root.querySelectorAll('.panel')).toHaveLength(3);
});
