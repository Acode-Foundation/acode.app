// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const router = { on: vi.fn() };
function load(name, dependencies) {
  const { code } = transformSync(fs.readFileSync(`client/components/dialogs/${name}.js`, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, tag, document, setTimeout, require: (name) => dependencies[name] });
  return module.exports.default;
}
const DialogBox = load('dialogBox', { './style.scss': {}, 'lib/glass': { refract: vi.fn() }, 'lib/Router': router });
const confirm = load('confirm', { './dialogBox': DialogBox });
const select = load('select', { './dialogBox': DialogBox });

afterEach(() => {
  document.body.replaceChildren();
  router.on.mockClear();
});

it.each(['OK', 'Cancel', 'overlay', 'navigation'])('settles confirmation on %s without approving a dismissal', async (action) => {
  const result = confirm('Archive promotion?', 'Click history will be kept.');
  if (action === 'navigation') router.on.mock.calls[0][1]();
  else if (action === 'overlay') document.querySelector('.dialog-box-overlay').click();
  else [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === action).click();
  expect(await result).toBe(action === 'OK');
});

it('offers choices as buttons for the keyboard and gives the one that was picked, or null', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  const picked = select('Status', ['none', 'paid']);
  const [first, second] = document.querySelectorAll('.options button');
  expect([first, second].map(({ textContent }) => textContent.trim())).toEqual(['None', 'Paid']);
  expect(document.activeElement).toBe(first);
  second.click();
  expect(await picked).toBe('paid');
  expect(document.activeElement).toBe(opener);
  document.querySelector('.dialog-box-container').remove();
  const dismissed = select('Status', ['none', 'paid']);
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(await dismissed).toBeNull();
});

it('leaves the focus alone when another page opens after a choice was made', async () => {
  const [opener, link] = [document.createElement('button'), document.createElement('button')];
  document.body.append(opener, link);
  opener.focus();
  const picked = select('Status', ['none', 'paid']);
  document.querySelector('.options button').click();
  expect(await picked).toBe('none');
  link.focus();
  for (const [, listener] of router.on.mock.calls) listener();
  expect(document.activeElement).toBe(link);
});
