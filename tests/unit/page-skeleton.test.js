// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import * as menus from '../../client/components/sideTabs/menus';
import * as ui from '../../client/components/ui';
import * as skeleton from '../../client/components/ui/skeleton';

const refract = vi.fn();
const pageSignal = vi.fn();
const tabs = load('client/components/tabs/index.js', {
  './style.scss': {},
  'components/ui': ui,
  'components/ui/skeleton': skeleton,
  'html-tag-js/ref': Ref,
  'html-tag-js/reactive': Reactive,
});
const SideTabs = load('client/components/sideTabs/index.js', {
  './style.scss': {},
  // Skeletons have no hero.
  './hero': {},
  // html-tag-js checks instanceof Promise, so bridge the VM's async return into this realm.
  'components/tabs': (...args) => Promise.resolve(tabs(...args)),
  'lib/glass': { refract },
  'lib/pageSignal': pageSignal,
});
const pageSkeleton = load('client/components/ui/pageSkeleton.js', {
  'components/sideTabs': SideTabs,
  'components/sideTabs/menus': menus,
  './skeleton': skeleton,
  './masonry': vi.fn(),
});

function load(file, dependencies) {
  const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    tag,
    window,
    document,
    URLSearchParams,
    setTimeout,
    getComputedStyle,
    sessionStorage,
    AbortController,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return Object.assign(module.exports.default, { TITLES: module.exports.TITLES });
}

async function open(url, detail) {
  window.history.replaceState(null, '', url);
  const page = pageSkeleton(window.location.pathname, detail);
  document.body.replaceChildren(page);
  await vi.waitFor(() => expect(page.querySelector('.tab-btn')).not.toBeNull());
  return {
    page,
    ids: [...page.querySelectorAll('.tab-btn')].map(({ dataset }) => dataset.tab),
    active: page.querySelector('.tab-btn.active').dataset.tab,
  };
}

beforeEach(() => sessionStorage.clear());

it('shows the menu of the page at once, for looks only', async () => {
  const { page, ids, active } = await open('/admin?tab=users');
  expect(ids).toEqual(Object.keys(menus.ADMIN_TABS));
  expect(active).toBe('users');
  expect(page.querySelector('.side-tabs').inert).toBe(true);
  // Outside of what is inert, or screen readers would miss it.
  expect(page.firstElementChild.getAttribute('role')).toBe('status');
  // Nothing may be left behind when the page replaces it.
  expect(pageSignal).not.toHaveBeenCalled();
  expect(refract).not.toHaveBeenCalled();
});

it('leaves out the tabs of a plugin that only its owner may have, unless the address has one', async () => {
  expect((await open('/plugin/example')).ids).toEqual(['description', 'changelogs', 'comments']);
  expect(await open('/plugin/example/security')).toMatchObject({ ids: ['description', 'changelogs', 'comments', 'security'], active: 'security' });
});

it('keeps what the server sent of a plugin', async () => {
  const detail = document.createElement('article');
  const { page } = await open('/plugin/example', detail);
  expect(page.querySelector('.tabs-main').firstElementChild).toBe(detail);
});

it('remembers which tabs the own profile had', async () => {
  expect((await open('/profile')).ids).toEqual(['dashboard', 'plugins', 'owned']);
  menus.rememberProfileTabs(['owned', 'plugins']);
  expect((await open('/profile')).ids).toEqual(['owned', 'plugins']);
});

it('has no menu on the profile of someone else', () => {
  expect(pageSkeleton('/profile/12').querySelector('.side-tabs')).toBeNull();
});

it('shows the titles that the pages have', () => {
  const pages = Object.entries(pageSkeleton.TITLES);
  expect(pages.length).toBeGreaterThan(10);
  for (const [page, texts] of pages) {
    const source = fs.readFileSync(`client/pages/${page}/index.js`, 'utf8');
    for (const text of texts) expect(source).toContain(text);
  }
  const root = pageSkeleton('/sponsors');
  expect(root.querySelector('.page-head h1').textContent).toBe('Our sponsors');
});

it('hides the words that only give a placeholder its size', () => {
  const root = pageSkeleton('/plugins');
  const texts = [...root.querySelectorAll('.skeleton-text')];
  expect(texts.length).toBeGreaterThan(0);
  expect(texts.every((node) => node.getAttribute('aria-hidden') === 'true')).toBe(true);
});
