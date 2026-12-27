const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const webpack = require('webpack');
const { HashedManifest, cleanOutput } = require('../../dev/buildOutput.cjs');

const MANIFEST = '.hashed.json';
const DAY = 24 * 60 * 60 * 1000;
let directory;
let output;
const files = () => fs.readdirSync(output).sort();

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-build-test-'));
  output = path.join(directory, 'public');
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

/** Builds a page whose lazy part says this and shows a picture of it. @returns {Promise<{ hashed: string[], kept: string[] }>} */
async function build(text, now) {
  fs.writeFileSync(path.join(directory, 'main.js'), "import('./lazy').then((lazy) => console.log(lazy.default));");
  fs.writeFileSync(path.join(directory, 'lazy.js'), `import poster from './poster.webp';\nexport default ['${text}', poster];`);
  fs.writeFileSync(path.join(directory, 'poster.webp'), text);
  cleanOutput(output, now);
  const kept = fs.existsSync(output) ? files() : [];
  const compiler = webpack({
    mode: 'production',
    context: directory,
    entry: './main.js',
    output: { path: output, filename: 'main.min.js', chunkFilename: '[name].[contenthash:8].chunk.js' },
    module: { rules: [{ test: /webp$/, type: 'asset/resource', generator: { filename: '[name].[contenthash:8][ext]' } }] },
    plugins: [new HashedManifest()],
  });
  const stats = await new Promise((resolve, reject) => compiler.run((error, result) => (error ? reject(error) : resolve(result))));
  expect(stats.hasErrors()).toBe(false);
  await new Promise((resolve) => compiler.close(resolve));
  const hashed = JSON.parse(fs.readFileSync(path.join(output, MANIFEST), 'utf8'));
  expect(hashed).toHaveLength(2);
  return { hashed, kept };
}

it('keeps the lazy files and pictures of the build before for a week after it was replaced', async () => {
  const start = Date.now();
  const first = await build('one', start);
  fs.writeFileSync(path.join(output, 'icon.webp'), 'old');
  // It was online for a month.
  const second = await build('two', start + 30 * DAY);
  expect(second.kept).toEqual([MANIFEST, ...first.hashed].sort());
  expect(files()).toEqual([MANIFEST, ...first.hashed, ...second.hashed, 'main.min.js'].sort());

  // `second` is still the current one, whatever the time of its files is.
  const third = await build('three', start + 36 * DAY);
  expect(third.kept).toEqual([MANIFEST, ...first.hashed, ...second.hashed].sort());
  const fourth = await build('four', start + 38 * DAY);
  expect(fourth.kept).toEqual([MANIFEST, ...second.hashed, ...third.hashed].sort());
});

it('still knows the current files after a build that failed', async () => {
  const start = Date.now();
  const { hashed } = await build('one', start);
  cleanOutput(output, start + 10 * DAY);
  cleanOutput(output, start + 20 * DAY);
  expect(files()).toEqual([MANIFEST, ...hashed].sort());
});

it('empties a folder without a manifest and accepts one that is missing', () => {
  expect(() => cleanOutput(output)).not.toThrow();
  fs.mkdirSync(output);
  for (const name of ['main.min.js', '12.chunk.js', '12.css']) fs.writeFileSync(path.join(output, name), 'old');
  cleanOutput(output);
  expect(files()).toEqual([]);
});
