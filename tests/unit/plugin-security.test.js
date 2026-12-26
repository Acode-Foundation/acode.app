// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';
import * as ui from '../../client/components/ui';
import * as empty from '../../client/components/ui/empty';
import * as skeleton from '../../client/components/ui/skeleton';

const { code } = transformSync(fs.readFileSync('client/components/pluginSecurity/index.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});
const module = { exports: {} };
const dependencies = {
  './style.scss': {},
  'components/dialogs/alert': vi.fn(),
  'components/dialogs/confirm': vi.fn(),
  'components/dialogs/prompt': vi.fn(),
  'components/ui': ui,
  'components/ui/empty': empty,
  'components/ui/skeleton': skeleton,
  'lib/helpers': {},
  'lib/relativeTime': {},
};
vm.runInNewContext(code, {
  module,
  exports: module.exports,
  tag,
  document,
  require(name) {
    if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
    return dependencies[name];
  },
});
const { ScanDetails } = module.exports;

const at = (file, line, evidence = 'eval(text)') => ({ id: 'js.eval', severity: 'high', message: 'Runs code from a text', file, line, evidence });

/** The places in each section, by its title. */
function sections(scan) {
  const details = ScanDetails({ scan: { recommendation: 'review', risk: 'high', ...scan } });
  return Object.fromEntries(
    [...details.querySelectorAll('.scan-section')].map((section) => [
      section
        .querySelector('h4')
        .textContent.replace(/\d+\s*$/, '')
        .trim(),
      [...section.querySelectorAll('.scan-places small')].map(({ textContent }) => textContent),
    ]),
  );
}

it('keeps the older places of a rule that also has new ones, and lists each place once', () => {
  expect(sections({ findings: [at('main.js', 4), at('lib.js', 9), at('lib.js', 12)], newFindings: [at('lib.js', 9)] })).toEqual({
    'New since the live version': ['lib.js:9'],
    'Other findings': ['main.js:4', 'lib.js:12'],
  });
});

it('has no other findings if all are new', () => {
  expect(sections({ findings: [at('main.js', 4)], newFindings: [at('main.js', 4)] })).toEqual({ 'New since the live version': ['main.js:4'] });
  expect(sections({ findings: [at('main.js', 4)] })).toEqual({ Findings: ['main.js:4'] });
  expect(sections({ findings: null, newFindings: null })).toEqual({});
});
