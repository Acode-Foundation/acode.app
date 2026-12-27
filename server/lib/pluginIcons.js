const fs = require('node:fs');
const { stat } = require('node:fs/promises');
const sharp = require('sharp');

/** The widths that can be asked for with `?size=`. Keep them equal to those in client/lib/pluginIcon.js (tested). */
const ICON_SIZES = [96, 192, 288];
/** Never SVG: a small one can take minutes to draw. */
const FORMATS = ['png', 'jpeg', 'webp', 'gif'];
const MAX_INPUT_PIXELS = 50_000_000;
/** About 6 KB each. Every worker has its own. */
const MAX_CACHED = 1500;
/** The small icons by file, size and time of the change, the one that was not used for longest first. */
const cache = new Map();
/** Icons that are made at the same time, and that may wait for it. After a restart, a list asks for dozens of new ones. */
const MAX_RESIZING = 2;
const MAX_WAITING = 200;
const waiting = [];
let resizing = 0;

/**
 * Sends the icon of a plugin, as WebP of the asked size if it is one of ours, and as it was uploaded otherwise.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} file
 */
async function sendPluginIcon(req, res, file) {
  const size = Number(req.query.size);
  const icon = ICON_SIZES.includes(size) ? await smallIcon(file, size).catch(() => null) : null;
  if (!icon) {
    res.sendFile(file);
    return;
  }
  res.set('Cache-Control', 'public, max-age=0').type('webp').send(icon);
}

/** @returns {Promise<Buffer | null>} Nothing if the original is better: smaller already, or not an image we resize */
async function smallIcon(file, size) {
  const { mtimeMs, size: bytes } = await stat(file);
  const key = `${file}|${size}|${mtimeMs}|${bytes}`;
  let icon = cache.get(key);
  if (icon) cache.delete(key);
  // The original is better than a long wait. The next request may find room.
  else if (waiting.length >= MAX_WAITING) return null;
  else icon = inTurn(() => resize(file, size, bytes));
  // Requests at the same time share the work.
  cache.set(key, icon);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return icon;
}

/** Runs few of these at once, because they share the threads and the memory with all other requests. */
async function inTurn(task) {
  if (resizing >= MAX_RESIZING) await new Promise((resolve) => waiting.push(resolve));
  else resizing++;
  try {
    return await task();
  } finally {
    // The next one takes this place.
    if (waiting.length) waiting.shift()();
    else resizing--;
  }
}

async function resize(file, size, bytes) {
  try {
    const image = sharp(await fs.promises.readFile(file), { limitInputPixels: MAX_INPUT_PIXELS });
    const { format, width, height } = await image.metadata();
    if (!FORMATS.includes(format)) return null;
    // Photos can be stored lying on their side, with a note to turn them that the small icon doesn't have.
    const upright = image.autoOrient();
    const icon = await upright.resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
    return Math.max(width, height) <= size && icon.length >= bytes ? null : icon;
  } catch {
    // The browser may still be able to show it.
    return null;
  }
}

module.exports = { ICON_SIZES, sendPluginIcon };
