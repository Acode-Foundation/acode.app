const fs = require('node:fs');
const path = require('node:path');

/** Beside `public`. A deploy builds here, so that the folder that is being served is never half built. */
const BUILDS = 'public-builds';
/** The one that is served, and those before it in case someone has to go back. */
const KEEP = 3;

/**
 * Makes the folder for the next build, with the files of the build that is served: `cleanOutput` (buildOutput.cjs) then keeps
 * the hashed files that open tabs still ask for, as it does when it builds into `public` itself. Their times are kept,
 * because they say when a file was replaced.
 * @param {string} root of the project
 * @param {string} name of the build
 * @returns {string} the folder to build into
 */
function prepare(root, name) {
  const target = path.join(root, BUILDS, name);
  if (fs.existsSync(target)) throw new Error(`Build ${name} already exists`);
  fs.mkdirSync(target, { recursive: true });
  const live = path.join(root, 'public');
  if (fs.existsSync(live)) fs.cpSync(fs.realpathSync(live), target, { recursive: true, preserveTimestamps: true });
  return target;
}

/**
 * Serves a build: `public` becomes a link to it. A link replaces another one in a single step, so no request finds the
 * folder missing or half of the files.
 * @param {string} root of the project
 * @param {string} target a folder from `prepare`
 */
function serve(root, target) {
  if (!fs.existsSync(path.join(target, 'main.min.js'))) throw new Error(`No build in ${target}`);
  const live = path.join(root, 'public');
  const link = `${live}.next`;
  fs.rmSync(link, { force: true });
  fs.symlinkSync(path.relative(root, target), link);
  const now = fs.lstatSync(live, { throwIfNoEntry: false });
  // Only the first time: a link can't replace a folder, so the folder is moved away, and is missing for an instant.
  if (now && !now.isSymbolicLink()) fs.renameSync(live, path.join(root, BUILDS, `before-${path.basename(target)}`));
  fs.renameSync(link, live);
  prune(root, target);
}

/** Removes all but the latest builds. Workers of the version before have ended by the time a third one is built. */
function prune(root, current) {
  const folder = path.join(root, BUILDS);
  const builds = fs
    .readdirSync(folder)
    .map((name) => path.join(folder, name))
    .filter((build) => build !== current)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const build of builds.slice(KEEP - 1)) fs.rmSync(build, { recursive: true, force: true, maxRetries: 3 });
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const [command, value] = process.argv.slice(2);
  if (command === 'prepare' && value) process.stdout.write(`${prepare(root, value)}\n`);
  else if (command === 'serve' && value) serve(root, path.resolve(value));
  else {
    process.stderr.write('Usage: node dev/publicBuilds.cjs prepare <name> | serve <folder>\n');
    process.exit(1);
  }
}

module.exports = { prepare, serve, BUILDS, KEEP };
