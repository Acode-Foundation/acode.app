// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import * as ui from '../../client/components/ui';
import * as skeleton from '../../client/components/ui/skeleton';

const scrollTo = vi.fn();
const logError = vi.fn();
const tabs = load('client/components/tabs/index.js', {
  './style.scss': {},
  'components/ui': ui,
  'components/ui/skeleton': skeleton,
  'html-tag-js/ref': Ref,
  'html-tag-js/reactive': Reactive,
});
const SideTabs = load('client/components/sideTabs/index.js', {
  './style.scss': {},
  './hero': {},
  // html-tag-js checks instanceof Promise, so bridge the VM's async return into this realm.
  'components/tabs': (...args) => Promise.resolve(tabs(...args)),
  'lib/glass': { refract: vi.fn() },
  'lib/pageSignal': () => new AbortController().signal,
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
    document,
    window: { scrollTo },
    console: { error: logError },
    setTimeout,
    getComputedStyle,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports.default;
}

/** Opens a page with a tab that is there and one that `load` returns. */
async function open(load) {
  const onChange = vi.fn();
  const page = SideTabs({
    label: 'Sections',
    onChange,
    tabs: [
      { id: 'first', label: 'First', content: () => tag('p', { textContent: 'First text' }) },
      { id: 'slow', label: 'Slow', content: load },
    ],
  });
  document.body.replaceChildren(page);
  await vi.waitFor(() => expect(page.textContent).toContain('First text'));
  return { page, onChange, choose: (id) => page.querySelector(`[data-tab="${id}"]`).click() };
}

beforeEach(() => {
  scrollTo.mockClear();
  logError.mockClear();
});

it('goes to the top when a tab is chosen, and not when its content arrives', async () => {
  let finish;
  const { page, onChange, choose } = await open(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  choose('slow');
  expect(scrollTo).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
  finish(tag('p', { textContent: 'Slow text' }));
  await vi.waitFor(() => expect(page.textContent).toContain('Slow text'));
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith('slow'));
  expect(scrollTo).toHaveBeenCalledOnce();
});

it('also goes to the top with the arrow keys', async () => {
  const { page } = await open(() => tag('p'));
  const target = page.querySelector('[data-tab="first"]');
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  expect(scrollTo).toHaveBeenCalledOnce();
});

it('leaves the address alone when another page was opened meanwhile', async () => {
  let finish;
  const { page, onChange, choose } = await open(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  choose('slow');
  page.remove();
  finish(tag('p', { textContent: 'Slow text' }));
  await vi.waitFor(() => expect(page.textContent).toContain('Slow text'));
  await new Promise((resolve) => setTimeout(resolve));
  expect(onChange).not.toHaveBeenCalled();
});

it('says that a tab could not be loaded, and loads it again on request or when it is opened again', async () => {
  const load = vi.fn(async () => {
    throw new Error('Loading chunk 12 failed');
  });
  const { page, choose } = await open(load);
  choose('slow');
  await vi.waitFor(() => expect(page.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded'));
  expect(page.querySelector('.tabs-loading')).toBeNull();
  expect(logError).toHaveBeenCalledOnce();

  page.querySelector('.tabs-error button').click();
  await vi.waitFor(() => expect(logError).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(page.querySelectorAll('.tabs-error')).toHaveLength(1));

  load.mockImplementation(async () => tag('p', { textContent: 'Slow text' }));
  choose('first');
  choose('slow');
  await vi.waitFor(() => expect(page.textContent).toContain('Slow text'));
  expect(load).toHaveBeenCalledTimes(3);
  expect(page.querySelector('.tabs-error')).toBeNull();
});
