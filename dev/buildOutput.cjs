const fs = require('node:fs');
const path = require('node:path');

/** Lazy scripts and styles and the media they show, whose names change with their content, and their compressed copies. */
const HASHED = /\.[a-f0-9]{8}\.(chunk\.js|css|mp4|webp)(\.(br|gz))?$/;
/** Names these files of the build that is in the folder. A dotfile, so it isn't served. Also read by `homePosterSrcset`. */
const MANIFEST = '.hashed.json';
/** How long a tab that was open during a deploy finds the files of its own build. */
const KEEP = 7 * 24 * 60 * 60 * 1000;

/**
 * Empties the folder before a build, except for the hashed files that were in use within the last week: a deploy builds into the
 * folder that is being served, and open tabs still ask for them. The time of a file is when its build was replaced.
 * @param {string} directory
 */
function cleanOutput(directory, now = Date.now()) {
  if (!fs.existsSync(directory)) return;
  const current = readManifest(directory);
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    // Kept until the new one is written, in case this build fails.
    if (name === MANIFEST) continue;
    if (HASHED.test(name)) {
      if (current.has(name)) {
        fs.utimesSync(file, now / 1000, now / 1000);
        continue;
      }
      if (now - fs.statSync(file).mtimeMs < KEEP) continue;
    }
    fs.rmSync(file, { recursive: true, maxRetries: 3 });
  }
}

function readManifest(directory) {
  try {
    return new Set(JSON.parse(fs.readFileSync(path.join(directory, MANIFEST), 'utf8')));
  } catch {
    // The first build, or one of an older version.
    return new Set();
  }
}

/** Writes the manifest for the next build. */
class HashedManifest {
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('HashedManifest', (compilation) => {
      // After the compressed copies were added.
      const stage = compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT;
      compilation.hooks.processAssets.tap({ name: 'HashedManifest', stage }, () => {
        const names = compilation.getAssets().flatMap(({ name }) => (HASHED.test(name) ? [name] : []));
        compilation.emitAsset(MANIFEST, new compiler.webpack.sources.RawSource(JSON.stringify(names)));
      });
    });
  }
}

module.exports = { HashedManifest, cleanOutput };
