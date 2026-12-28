// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

it('shows the chosen theme, changes it, and follows a change made elsewhere', () => {
  const { code } = transformSync(fs.readFileSync('client/components/themeSwitch/index.js', 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
    plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
  });
  let choice = 'system';
  let changed;
  const theme = {
    getThemeChoice: () => choice,
    chooseTheme: vi.fn(),
    onThemeChange: (listener) => {
      changed = listener;
    },
  };
  const modules = { './style.scss': {}, 'components/ui/segments': {}, 'lib/theme': theme };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: (name) => modules[name], tag, document });
  const row = module.exports.ThemeRow();
  const buttons = [...row.querySelectorAll('button')];
  const pressed = () => buttons.filter((button) => button.getAttribute('aria-pressed') === 'true').map(({ title }) => title);
  expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual(['Auto', 'Light', 'Dark']);
  expect(pressed()).toEqual(['Auto']);
  buttons[1].click();
  expect(theme.chooseTheme).toHaveBeenCalledWith('light');
  choice = 'dark';
  changed();
  expect(pressed()).toEqual(['Dark']);
});
