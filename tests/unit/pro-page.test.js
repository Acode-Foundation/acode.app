import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { transformAsync } from '@babel/core';
import { withAccountRedirect } from '../../client/lib/appSource';
import themes from '../../client/pages/pro/themes.json';

const file = path.resolve(import.meta.dirname, '../../client/pages/pro/index.js');
const { code } = await transformAsync(fs.readFileSync(file, 'utf8'), {
  filename: file,
  babelrc: false,
  configFile: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/syntax-parser.js', 'html-tag-js/jsx/jsx-to-tag.js'],
});

beforeEach(() => vi.stubGlobal('location', new URL('https://acode.app/pro')));
afterEach(() => vi.unstubAllGlobals());

async function render(props, { user = null, status }) {
  const nodes = [];
  const exports = {};
  const dependencies = {
    'html-tag-js/ref': () => ({}),
    'lib/appSource': { isIOSSource: () => false },
    'lib/helpers': { getLoggedInUser: async () => user, hideLoading() {}, showLoading() {}, withRedirect: withAccountRedirect },
    './appIcons': { appIcons: [], proIconIndex: 0 },
    './themes.json': themes,
  };
  vm.runInNewContext(code, {
    exports,
    process: { env: {} },
    fetch: async () => ({ json: async () => status }),
    require: (name) => dependencies[name] ?? {},
    // Compiled JSX passes the class name, children and other attributes, each only when set.
    tag(type, ...parts) {
      const node = {
        type,
        className: parts.find((part) => typeof part === 'string'),
        children: parts.find(Array.isArray),
        attributes: parts.find((part) => part && typeof part === 'object' && !Array.isArray(part)),
      };
      nodes.push(node);
      return node;
    },
  });
  await exports.default(props);
  return nodes;
}

const price = { isPro: false, price: '799', symbol: '₹' };

it.each([
  ['the website', {}, '/pro'],
  ['the app', { redirect: 'app' }, '/pro?redirect=app'],
])('returns to the page opened from %s after signing in', async (_name, props, expected) => {
  const nodes = await render(props, { status: price });
  const login = nodes.find(({ type }) => type === 'a').attributes;
  const url = new URL(login.href, 'https://acode.app');
  expect(url.pathname).toBe('/login');
  expect(url.searchParams.get('redirect')).toBe(expected);
});

it('shows the reason instead of an empty price when Pro is unavailable', async () => {
  const nodes = await render({}, { status: { error: 'Not available right now.' } });
  expect(nodes).toHaveLength(1);
  expect(nodes[0].className).toBe('error');
  expect(JSON.stringify(nodes[0].children)).toContain('Not available right now.');
});

it('has every color the preview needs for each theme', () => {
  expect(new Set(themes.map(({ name }) => name)).size).toBe(themes.length);
  for (const theme of themes) {
    for (const key of ['header', 'headerText', 'body', 'text', 'active', 'button', 'buttonText']) {
      expect(theme[key], `${theme.name} ${key}`).toMatch(/^rgba?\(/);
    }
  }
});
