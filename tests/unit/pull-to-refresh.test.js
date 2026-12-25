// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const { code } = transformSync(fs.readFileSync('client/pages/admin/pullToRefresh.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});
let scroller;
let root;
let refresh;
let button;
let lifecycle;

beforeEach(() => {
  vi.useFakeTimers();
  lifecycle = new AbortController();
  document.body.innerHTML = '<div><section><p>Text</p><input><nav class="mobile-nav"><b></b></nav></section></div>';
  scroller = document.querySelector('div');
  root = document.querySelector('section');
  refresh = vi.fn(async () => {});
  button = { refresh };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, tag, setTimeout: (...args) => setTimeout(...args) });
  module.exports.default({ scroller, root, getButton: () => button, signal: lifecycle.signal });
});

afterEach(() => {
  lifecycle.abort();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function send(type, target, x, y, fingers = 1) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  event.touches = type === 'touchend' ? [] : Array.from({ length: fingers }, () => ({ clientX: x, clientY: y }));
  target.dispatchEvent(event);
  return event.defaultPrevented;
}

function pull(target, { down = 200, right = 0, fingers = 1 } = {}) {
  send('touchstart', target, 100, 100, fingers);
  const prevented = send('touchmove', target, 100 + right, 100 + down, fingers);
  send('touchend', target);
  return prevented;
}

it('refreshes the open tab once and hides again', async () => {
  expect(pull(root.querySelector('p'))).toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
  const indicator = root.querySelector('.pull-indicator');
  expect(indicator.classList.contains('is-loading')).toBe(true);
  pull(root.querySelector('p'));
  expect(refresh).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(500);
  expect(indicator.className).toBe('pull-indicator');
});

it('ignores short pulls, other directions, two fingers, fields and the bottom bar', () => {
  const text = root.querySelector('p');
  pull(text, { down: 60 });
  expect(pull(text, { down: -200 })).toBe(false);
  expect(pull(text, { down: 100, right: 150 })).toBe(false);
  expect(pull(text, { fingers: 2 })).toBe(false);
  expect(pull(root.querySelector('input'))).toBe(false);
  expect(pull(root.querySelector('b'))).toBe(false);
  expect(refresh).not.toHaveBeenCalled();
});

it('leaves scrolling alone away from the top, without a refresh button and after leaving', () => {
  const text = root.querySelector('p');
  scroller.scrollTop = 20;
  expect(pull(text)).toBe(false);
  scroller.scrollTop = 0;
  button = undefined;
  expect(pull(text)).toBe(false);
  button = { refresh };
  lifecycle.abort();
  expect(pull(text)).toBe(false);
  expect(refresh).not.toHaveBeenCalled();
});
