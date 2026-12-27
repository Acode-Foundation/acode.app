// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync('server/index.hbs', 'utf8');
const script = html.match(/<script id="polyfills">([\s\S]*?)<\/script>\n/)[1];

/** A browser without these. @returns {string[]} What the script writes into the page */
function open(...missing) {
  const written = [];
  const context = vm.createContext({ document: { write: (text) => written.push(text) } });
  vm.runInContext(
    `globalThis.window = globalThis; globalThis.structuredClone = () => {}; ${missing.map((name) => `delete ${name};`).join('')}`,
    context,
  );
  vm.runInContext(script, context);
  return written;
}

it('loads nothing more in a browser that has everything', () => {
  expect(open()).toEqual([]);
});

it.each([
  'Iterator',
  'Iterator.prototype.map',
  'Set.prototype.union',
  'Object.groupBy',
  'Promise.withResolvers',
  'Array.prototype.toSorted',
  'structuredClone',
])('loads the polyfills in a browser without %s, before the page', (name) => {
  expect(open(name)).toEqual(['<script defer src="/polyfills.min.js"></script>']);
  expect(html.indexOf('id="polyfills"')).toBeLessThan(html.indexOf('src="/main.min.js"'));
});

it('has a polyfill for everything the check asks for', () => {
  const polyfills = fs.readFileSync('client/polyfills.js', 'utf8');
  for (const name of ['iterator', 'set', 'object/group-by', 'promise/with-resolvers', 'array/to-sorted', 'structured-clone'])
    expect(polyfills).toContain(`'core-js/stable/${name}'`);
  // The whole library is what made every page slow.
  expect(fs.readFileSync('client/main.js', 'utf8')).not.toContain('core-js');
});
