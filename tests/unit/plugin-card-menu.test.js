// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as formatNumber from '../../client/lib/formatNumber';
import * as pluginIcon from '../../client/lib/pluginIcon';

const compile = (file) =>
  transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  }).code;
const sources = { menu: compile('client/components/actionMenu/index.js'), plugins: compile('client/components/plugins/index.js') };

function load(source, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(sources[source], {
    module,
    exports: module.exports,
    tag,
    window,
    document,
    fetch,
    URLSearchParams,
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
      return dependencies[name];
    },
  });
  return module.exports.default;
}

const plugin = {
  id: 'demo.git',
  name: 'Git',
  version: '1.0.0',
  user_id: 7,
  supported_editor: 'all',
  status_text: 'approved',
  package_updated_at: '2026-10-01',
};
let router;
let confirm;

async function cards(user, extra) {
  fetch = vi.fn(async () => ({ json: async () => [{ ...plugin, ...extra }] }));
  const Plugins = load('plugins', {
    './style.scss': {},
    'components/actionMenu': load('menu', { './style.scss': {}, 'lib/glass': { refract: vi.fn() }, 'lib/Router': router }),
    'components/adsense': vi.fn(),
    'components/dialogs/alert': vi.fn(),
    'components/dialogs/confirm': confirm,
    'components/dialogs/select': vi.fn(),
    'components/editorType': ({ type }) => tag('i', { className: type }),
    'components/pluginStatus': () => tag('i'),
    'lib/formatNumber': formatNumber,
    'lib/helpers': { calcRating: () => '90%', getLoggedInUser: async () => user, showLoading: vi.fn(), hideLoading: vi.fn() },
    'lib/pluginIcon': pluginIcon,
    'lib/relativeTime': { since: () => '3 months ago' },
    'lib/Router': router,
  });
  document.body.replaceChildren(await Plugins({}));
  return document.querySelector('.plugin');
}

const menuButton = () => document.querySelector('.plugin-head button');
const items = () => [...document.querySelectorAll('[role=menuitem]')];
let fetch;

beforeEach(() => {
  router = { on: vi.fn(), off: vi.fn(), loadUrl: vi.fn(), reload: vi.fn() };
  confirm = vi.fn(async () => false);
});

it('shows when the plugin was updated in the head of the card, and no menu to visitors', async () => {
  const card = await cards(null);
  expect(card.querySelector('.plugin-head > span').textContent).toBe('Updated 3 months ago');
  expect(card.querySelector('button')).toBeNull();
});

it.each([
  [{ price: '5.00', currencySymbol: '$' }, '$5.00v1.0.0'],
  [{ price: '5.00', currencySymbol: '$', owned: true }, 'Ownedv1.0.0'],
  [{ price: 0, owned: true }, 'Freev1.0.0'],
])('shows the price in place of the id: %o', async (extra, expected) => {
  const card = await cards(null, extra);
  expect(card.querySelector('.plugin-facts').textContent.replace(/\s/g, '')).toBe(expected);
  expect(card.textContent).not.toContain(plugin.id);
});

it.each([
  [999, '999'],
  [1000, '1K'],
  [206151, '206.2K'],
  [1250000, '1.3M'],
])('shortens %d downloads to %s and keeps the exact number in the tooltip', async (downloads, text) => {
  const count = (await cards(null, { downloads })).querySelector('[title$=downloads]');
  expect(count.textContent.trim()).toBe(text);
  expect(count.title.replace(/\D/g, '')).toBe(String(downloads));
});

it.each([
  ['the owner', { id: 7 }, ['Edit', 'Delete']],
  ['an admin', { id: 1, isAdmin: true }, ['Delete']],
  ['another user', { id: 2 }, null],
])('offers %s the right actions', async (_who, user, expected) => {
  await cards(user);
  if (!expected) return expect(menuButton()).toBeNull();
  menuButton().click();
  expect(items().map((item) => item.textContent.trim())).toEqual(expected);
});

it('opens the menu without following the link of the card, and runs one action', async () => {
  const card = await cards({ id: 7 });
  const followed = vi.fn();
  card.addEventListener('click', followed);
  const click = new MouseEvent('click', { bubbles: true, cancelable: true });
  menuButton().dispatchEvent(click);
  expect(click.defaultPrevented).toBe(true);
  expect(followed).not.toHaveBeenCalled();
  expect(menuButton().getAttribute('aria-expanded')).toBe('true');
  items()[0].click();
  expect(router.loadUrl).toHaveBeenCalledExactlyOnceWith('/publish?mode=update&id=demo.git');
  expect(items()).toHaveLength(0);
  menuButton().click();
  items()[1].click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  // Not confirmed, so nothing was deleted.
  expect(fetch).toHaveBeenCalledOnce();
});

it('is used with the keyboard, and closes on Escape, a tap outside and scrolling', async () => {
  await cards({ id: 7 });
  const key = (name) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  const open = () => menuButton().click();
  open();
  expect(document.activeElement).toBe(items()[0]);
  key('ArrowDown');
  expect(document.activeElement).toBe(items()[1]);
  key('ArrowDown');
  expect(document.activeElement).toBe(items()[0]);
  key('ArrowUp');
  expect(document.activeElement).toBe(items()[1]);
  key('Escape');
  expect(items()).toHaveLength(0);
  expect(document.activeElement).toBe(menuButton());
  expect(menuButton().getAttribute('aria-expanded')).toBe('false');
  open();
  document.querySelector('.action-menu-mask').click();
  expect(items()).toHaveLength(0);
  open();
  window.dispatchEvent(new Event('scroll'));
  expect(items()).toHaveLength(0);
  expect(router.off).toHaveBeenCalledTimes(3);
});
