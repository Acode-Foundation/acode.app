const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');

/**
 * A temporary copy of the server code. The database and the plugin folders are found relative to the code, so
 * everything that runs from the copy uses `<copy>/data` and can't reach the real `data/`.
 * @returns {{ root: string, remove: () => void }}
 */
module.exports = function serverCopy() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acode-server-')));
  for (const name of ['server', 'shared', 'constants.mjs']) fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
  for (const dir of ['data/plugins', 'data/icons']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(root, 'node_modules'));
  return { root, remove: () => fs.rmSync(root, { recursive: true, force: true }) };
};
