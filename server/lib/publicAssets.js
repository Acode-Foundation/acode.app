const fs = require('node:fs');
const path = require('node:path');

/** Lazy scripts and styles and the media they show, which webpack names after their content. */
const HASHED = /\.[a-f0-9]{8}\.(css|chunk\.js|mp4|webp)$/;

function isHashed(filename) {
  return HASHED.test(filename);
}

function sendPublicAsset(req, res, file, next) {
  // Companions are an internal delivery detail, not standalone assets.
  if (/\.(br|gz)$/.test(file)) return res.sendStatus(404);
  let selected = file;
  if (/\.(js|css|svg)$/.test(file)) {
    res.vary('Accept-Encoding');
    // Only dev watchers need the stale-companion guard. Production emission
    // and deployment copy order do not guarantee matching modification times.
    const development = process.env.NODE_ENV === 'development';
    const modified = development && fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    const available = [
      ['br', '.br'],
      ['gzip', '.gz'],
    ].filter(([, suffix]) => {
      if (req.headers.range) return false;
      const companion = fs.statSync(file + suffix, { throwIfNoEntry: false });
      return companion && (!development || companion.mtimeMs >= modified);
    });
    const encoding = req.acceptsEncodings(...available.map(([name]) => name), 'identity');
    if (!encoding) return res.sendStatus(406);
    if (encoding !== 'identity') {
      selected += available.find(([name]) => name === encoding)[1];
      res.setHeader('Content-Encoding', encoding);
    }
  }
  res.type(path.extname(file));
  res.setHeader('Cache-Control', isHashed(file) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
  // With a root, because Express refuses paths with a hidden folder in them, such as a worktree in `.claude`.
  res.sendFile(path.basename(selected), { root: path.dirname(selected), cacheControl: false }, (error) => {
    // sendFile has already supplied Content-Range. Keep the protocol response
    // instead of letting the application's generic error handler turn it into 500.
    if (error?.status === 416 && !res.headersSent) return res.status(416).end();
    // The browser left before it had the whole file, so nobody waits for an answer. Not by the code of the error, because
    // a connection can end in many ways. Without a callback, Express ignores most of them itself.
    if (error && req.socket.destroyed) return;
    if (error) next(error);
  });
}

/** The hashed files of the last production build (dev/buildOutput.cjs), because those of earlier ones are kept for a while. */
function currentFiles(directory) {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, '.hashed.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Webpack adds content hashes to these images. Use the deployed files so the
// preload and the responsive image resolve to the same request.
function homePosterSrcset(directory) {
  let files;
  try {
    files = currentFiles(directory) || fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return '';
    throw error;
  }
  // Skip ambiguous widths rather than preloading a stale build's asset.
  return [480, 800, 1024]
    .flatMap((width) => {
      const matches = files.filter((name) => new RegExp(`^acode-poster-${width}[.][a-f0-9]{8}[.]webp$`).test(name));
      return matches.length === 1 ? [`/${matches[0]} ${width}w`] : [];
    })
    .join(', ');
}

module.exports = { sendPublicAsset, isHashed, homePosterSrcset };
