const { spawnSync } = require('node:child_process');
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

describe('a build beside the folder that is served', () => {
  const { prepare, serve, BUILDS, KEEP, SERVED } = require('../../dev/publicBuilds.cjs');
  let live;
  const served = () => fs.readdirSync(live).sort();
  /** The builds that are kept, without the list of them. */
  const builds = () =>
    fs
      .readdirSync(path.join(directory, BUILDS))
      .filter((name) => name !== SERVED)
      .sort();
  const deploy = async (name) => {
    output = prepare(directory, name);
    await build(name, Date.now());
    serve(directory, output);
  };

  beforeEach(() => {
    live = path.join(directory, 'public');
  });

  it('leaves the served folder complete while it builds, keeps the files of open tabs and switches in one step', async () => {
    const start = Date.now();
    // As a server has it before its first deploy of this kind: a folder.
    const first = await build('one', start);
    const before = served();

    output = prepare(directory, 'two');
    expect(files()).toEqual(before);
    const second = await build('two', start + DAY);
    expect(second.kept).toEqual([MANIFEST, ...first.hashed].sort());
    expect(served()).toEqual(before);

    serve(directory, output);
    expect(fs.lstatSync(live).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(live)).toBe(path.join(BUILDS, 'two'));
    expect(served()).toEqual([MANIFEST, ...first.hashed, ...second.hashed, 'main.min.js'].sort());
    expect(builds()).toEqual(['before-two', 'two']);

    // From now on a link replaces a link, and files that were replaced a week ago go as before.
    output = prepare(directory, 'three');
    const third = await build('three', start + 9 * DAY);
    serve(directory, output);
    expect(fs.readlinkSync(live)).toBe(path.join(BUILDS, 'three'));
    expect(served()).toEqual([MANIFEST, ...second.hashed, ...third.hashed, 'main.min.js'].sort());
    expect(fs.existsSync(`${live}.next`)).toBe(false);
  });

  it('keeps the latest builds only', async () => {
    for (const name of ['one', 'two', 'three', 'four', 'five']) await deploy(name);
    expect(builds()).toEqual(['five', 'four', 'three']);
    expect(KEEP).toBe(3);
    expect(served()).toContain('main.min.js');
  });

  it('removes the builds of deploys that failed, and never one that was served for them', async () => {
    await deploy('one');
    await deploy('two');
    // Two deploys that stopped after their build, and one that was ended in the middle of it.
    for (const name of ['failed-1', 'failed-2']) {
      output = prepare(directory, name);
      await build(name, Date.now());
    }
    fs.mkdirSync(path.join(directory, BUILDS, 'half'));
    expect(fs.readlinkSync(live)).toBe(path.join(BUILDS, 'two'));

    await deploy('three');
    expect(builds()).toEqual(['one', 'three', 'two']);
    expect(JSON.parse(fs.readFileSync(path.join(directory, BUILDS, SERVED), 'utf8'))).toEqual(['one', 'two', 'three']);
  });

  it('goes back to an earlier build, and keeps the one that is served when the list is lost', async () => {
    await deploy('one');
    await deploy('two');
    serve(directory, path.join(directory, BUILDS, 'one'));
    expect(fs.readlinkSync(live)).toBe(path.join(BUILDS, 'one'));
    expect(builds()).toEqual(['one', 'two']);

    fs.rmSync(path.join(directory, BUILDS, SERVED));
    await deploy('three');
    expect(builds()).toEqual(['one', 'three']);
    expect(() => serve(directory, path.join(directory, 'elsewhere'))).toThrow('is not in public-builds');
  });

  it('goes on when tidying up after the switch fails, and the deploy script never removes the build that is served', async () => {
    await deploy('one');
    output = prepare(directory, 'two');
    await build('two', Date.now());
    // As a full disk: the list of served builds can't be written.
    const write = fs.writeFileSync;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
      if (path.basename(String(file)) === SERVED) throw new Error('ENOSPC: no space left on device');
      return write(file, ...rest);
    });
    try {
      expect(() => serve(directory, output)).not.toThrow();
      expect(stderr.mock.calls.flat().join('')).toContain('Earlier builds not removed: ENOSPC');
    } finally {
      vi.restoreAllMocks();
    }
    expect(fs.readlinkSync(live)).toBe(path.join(BUILDS, 'two'));
    expect(fs.existsSync(path.join(live, 'main.min.js'))).toBe(true);

    // What scripts/deploy.sh does when it ends: it removes the build of a deploy that failed, but not this one.
    const script = fs.readFileSync(path.resolve(__dirname, '../../scripts/deploy.sh'), 'utf8');
    const discard = script.slice(script.indexOf('discard() {'), script.indexOf('trap discard EXIT'));
    const run = (folder) =>
      spawnSync('bash', ['-c', `set -euo pipefail; build="$1"; ${discard} discard`, 'bash', folder], { cwd: directory, encoding: 'utf8' });
    expect(run(path.join(directory, BUILDS, 'two')).status).toBe(0);
    expect(fs.existsSync(path.join(live, 'main.min.js'))).toBe(true);
    const failed = prepare(directory, 'failed');
    expect(run(failed).status).toBe(0);
    expect(fs.existsSync(failed)).toBe(false);
    expect(run('').status).toBe(0);

    // The next deploy tidies up, and keeps what was served.
    await deploy('three');
    expect(builds()).toEqual(['one', 'three', 'two']);
  });

  it('refuses a folder without a build, and a name that was used', () => {
    output = prepare(directory, 'empty');
    expect(() => serve(directory, output)).toThrow('No build');
    expect(fs.existsSync(live)).toBe(false);
    expect(() => prepare(directory, 'empty')).toThrow('already exists');
  });
});
