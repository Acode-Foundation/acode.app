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
const fetch = vi.fn();
const dependencies = {
  './style.scss': {},
  'components/dialogs/alert': vi.fn(),
  'components/dialogs/confirm': vi.fn(async () => true),
  'components/dialogs/prompt': vi.fn(),
  'components/ui': ui,
  'components/ui/empty': empty,
  'components/ui/skeleton': skeleton,
  'lib/helpers': { downloadFile: vi.fn() },
  'lib/relativeTime': { since: () => 'today' },
};
vm.runInNewContext(code, {
  module,
  exports: module.exports,
  tag,
  document,
  fetch,
  TypeError,
  require(name) {
    if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
    return dependencies[name];
  },
});
const { default: PluginSecurity, ScanDetails } = module.exports;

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

it('lets the page load again after a held update was approved, because the version of the plugin changed', async () => {
  const scan = { id: 7, version: '2.0.0', status: 'pending', recommendation: 'review', reasons: [] };
  const answer = (data) => ({ ok: true, json: async () => data });
  fetch.mockResolvedValueOnce(answer({ pending: scan, scans: [scan] })).mockResolvedValueOnce(answer({ message: 'Version 2.0.0 is now live.' }));
  const onReviewed = vi.fn();
  const root = PluginSecurity({ pluginId: 'test.plugin', isAdmin: true, onReviewed });
  await vi.waitFor(() => expect(root.querySelector('.scan-actions button')).not.toBeNull());
  root.querySelector('.scan-actions button').click();
  await vi.waitFor(() => expect(onReviewed).toHaveBeenCalledOnce());
  expect(fetch.mock.calls.at(-1)[0]).toBe('/api/plugin/scans/7/review');
  // The last argument keeps the dialog open while the page loads again.
  expect(dependencies['components/dialogs/alert']).toHaveBeenLastCalledWith('Done', 'Version 2.0.0 is now live.', null, true);
});

it.each([
  ['the server refuses it, because the update was reviewed', new Error('Not found'), 1],
  ['there is no connection', new TypeError('Failed to fetch'), 0],
])('loads the page again after a failed download only if that can help (%s)', async (_case, error, reloads) => {
  const scan = { id: 7, version: '2.0.0', status: 'pending', recommendation: 'review', reasons: [] };
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ pending: scan, scans: [scan] }) });
  dependencies['lib/helpers'].downloadFile.mockRejectedValueOnce(error);
  const onReviewed = vi.fn();
  const root = PluginSecurity({ pluginId: 'test.plugin', isAdmin: true, onReviewed });
  await vi.waitFor(() => expect(root.querySelector('.scan-actions button')).not.toBeNull());
  const button = root.querySelectorAll('.scan-actions button')[2];
  button.click();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(onReviewed).toHaveBeenCalledTimes(reloads);
});
