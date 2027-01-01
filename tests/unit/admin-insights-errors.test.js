// @vitest-environment jsdom

import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import Ref from 'html-tag-js/ref';
import createRefreshButton from '../../client/components/refreshButton';
import * as ui from '../../client/components/ui';
import * as empty from '../../client/components/ui/empty';
import * as skeleton from '../../client/components/ui/skeleton';
import * as formatNumber from '../../client/lib/formatNumber';
import listInsights from '../../client/pages/admin/listInsights';

const compile = (name) =>
  transformSync(fs.readFileSync(`client/pages/admin/${name}.js`, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  }).code;
let lifecycle;
const board = () => ({ root: document.createElement('div'), update: vi.fn(), showError: vi.fn() });
const ok = (data) => ({ ok: true, json: async () => data });

beforeEach(() => {
  lifecycle = new AbortController();
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  lifecycle.abort();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('says that the statistics of a list failed, but keeps those from before', async () => {
  const boards = [board(), board()];
  const render = vi.fn();
  const load = listInsights({ section: 'users', boards, render, signal: lifecycle.signal });
  fetch.mockResolvedValue({ ok: false, status: 500 });
  expect(await load()).toBe(false);
  expect(boards[0].showError).toHaveBeenCalledWith('Failed to load the statistics. Refresh to try again.');
  expect(boards[1].update).toHaveBeenCalledWith([]);
  fetch.mockResolvedValue(ok({ total: 1 }));
  expect(await load()).toBe(true);
  expect(render).toHaveBeenCalledWith({ total: 1 });
  fetch.mockRejectedValue(new Error('Offline'));
  expect(await load()).toBe(false);
  expect(boards[0].showError).toHaveBeenCalledOnce();
  expect(boards[1].update).toHaveBeenCalledOnce();
});

it('shows nothing after leaving the page', async () => {
  const boards = [board(), board()];
  const load = listInsights({ section: 'users', boards, render: vi.fn(), signal: lifecycle.signal });
  fetch.mockImplementation(async () => {
    lifecycle.abort();
    throw new DOMException('Aborted', 'AbortError');
  });
  expect(await load()).toBe(false);
  expect(boards[0].showError).not.toHaveBeenCalled();
});

function mount(name) {
  const cards = board();
  const Input = ({ inputRef, label: _label, ...props }) => {
    const input = tag('input', props);
    if (inputRef) inputRef.el = input;
    return input;
  };
  const Segments = () => document.createElement('div');
  const modules = {
    'components/input': Input,
    'components/refreshButton': createRefreshButton,
    'html-tag-js/ref': Ref,
    'lib/formatNumber': formatNumber,
    '../../../shared/verification': { SIGNALS: {} },
    'components/ui/board': () => cards,
    'components/ui/card': () => document.createElement('div'),
    'components/ui/empty': empty,
    'components/ui/skeleton': skeleton,
    'components/ui/segments': Segments,
    'components/ui': ui,
  };
  const module = { exports: {} };
  vm.runInNewContext(compile(name), {
    module,
    exports: module.exports,
    require: (path) => ({ __esModule: true, default: modules[path] || vi.fn(), ...modules[path] }),
    tag,
    console,
    AbortController,
    setTimeout,
    fetch: (...args) => fetch(...args),
  });
  return { root: module.exports.default({ signal: lifecycle.signal }), cards };
}

it('replaces the loading text of the settings and the verification tab after an error', async () => {
  fetch.mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'Database is locked' }) });
  const settings = mount('settings');
  // It has no statistics of its own, only the values of the settings.
  await vi.waitFor(() => expect(settings.root.querySelector('.setting-status').textContent).toBe('Failed to load. Refresh to try again.'));
  expect([...settings.root.querySelectorAll('.setting-status')].map((status) => status.textContent)).toEqual(
    Array(3).fill('Failed to load. Refresh to try again.'),
  );
  const verification = mount('verification');
  await vi.waitFor(() => expect(verification.root.querySelector('.status-text').textContent).toBe('Database is locked'));
  expect(verification.cards.update).toHaveBeenCalledWith([]);
});
