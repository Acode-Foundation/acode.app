const fs = require('node:fs');
const path = require('node:path');

/** Beside `public`. A deploy builds here, so that the folder that is being served is never half built. */
const BUILDS = 'public-builds';
/** The one that is served, and those that were served before it, in case someone has to go back. */
const KEEP = 3;
/** In `public-builds`: the names of the builds that were served, oldest first. A deploy that failed left one that is not in it. */
const SERVED = 'served.json';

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
 * folder missing or half of the files. Then it removes every build but the latest that were served, also those of deploys
 * that failed before this step. Once the build is served, nothing here fails anymore: the deploy must go on to the
 * workers, and its cleanup after a failure would remove the folder that the site needs.
 * @param {string} root of the project
 * @param {string} target a folder from `prepare`
 */
function serve(root, target) {
  const folder = path.join(root, BUILDS);
  const name = path.basename(target);
  if (path.dirname(target) !== folder) throw new Error(`${target} is not in ${BUILDS}`);
  if (!fs.existsSync(path.join(target, 'main.min.js'))) throw new Error(`No build in ${target}`);
  const live = path.join(root, 'public');
  const link = `${live}.next`;
  const served = readServed(folder);
  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(path.join(BUILDS, name), link);
  const now = fs.lstatSync(live, { throwIfNoEntry: false });
  if (now && !now.isSymbolicLink()) {
    // Only the first time: a link can't replace a folder, so the folder is moved away, and is missing for an instant.
    const before = path.join(folder, `before-${name}`);
    fs.renameSync(live, before);
    try {
      fs.renameSync(link, live);
    } catch (error) {
      // Back to where it was, or the site has no files at all.
      fs.renameSync(before, live);
      throw error;
    }
    served.push(path.basename(before));
  } else {
    // Also if the list was lost: the build that is served until now is never removed here.
    const previous = now && path.basename(fs.readlinkSync(live));
    if (previous && !served.includes(previous)) served.push(previous);
    fs.renameSync(link, live);
  }
  try {
    tidy(folder, [...served.filter((build) => build !== name), name].slice(-KEEP));
  } catch (error) {
    // The next deploy tidies up: it never removes the build that is served, also without the list.
    process.stderr.write(`Earlier builds not removed: ${error.message}\n`);
  }
}

/** Writes down which builds were served, and removes all others. */
function tidy(folder, kept) {
  fs.writeFileSync(path.join(folder, SERVED), JSON.stringify(kept));
  for (const build of fs.readdirSync(folder)) {
    if (build !== SERVED && !kept.includes(build)) fs.rmSync(path.join(folder, build), { recursive: true, force: true, maxRetries: 3 });
  }
}

function readServed(folder) {
  try {
    const names = JSON.parse(fs.readFileSync(path.join(folder, SERVED), 'utf8'));
    return names.filter((name) => typeof name === 'string' && fs.existsSync(path.join(folder, name)));
  } catch {
    // The first build.
    return [];
  }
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

module.exports = { prepare, serve, BUILDS, KEEP, SERVED };
