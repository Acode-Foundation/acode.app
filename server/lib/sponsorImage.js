const crypto = require('node:crypto');
const fs = require('node:fs');
const { mkdir, writeFile, rm } = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { fileInDir } = require('./pluginScanner');

const SPONSOR_IMAGES_DIR = path.resolve(__dirname, '../../data/sponsors');
// The website tells people the same limit.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// Photos of phones have up to 48 megapixels.
const MAX_INPUT_PIXELS = 50_000_000;
/** Larger logos are stored as WebP within these limits. The largest place for a logo is far smaller. */
const MAX_STORED_BYTES = 512 * 1024;
const MAX_STORED_SIDE = 1024;
/** Formats stored as uploaded, keyed by sharp's format name. */
const KEPT_FORMATS = { png: 'png', jpeg: 'jpg', webp: 'webp' };
/**
 * Extensions the image route serves, with the type it serves them as. Uploads
 * are now stored as png, jpg or webp; the rest are raster types that earlier
 * uploads were saved as (the extension was the upload's MIME subtype). Never SVG
 * or HTML, which can run script.
 */
const SERVED_TYPES = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  pjpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  'x-ms-bmp': 'image/bmp',
  ico: 'image/x-icon',
  'x-icon': 'image/x-icon',
  'vnd.microsoft.icon': 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
  jxl: 'image/jxl',
};
// Longest first, so `.vnd.microsoft.icon` isn't read as an unknown `.icon`.
const SERVED_EXTENSIONS = Object.keys(SERVED_TYPES).sort((a, b) => b.length - a.length);
const IMAGE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // Opening a logo directly must never run anything, whatever its bytes are.
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
};

/**
 * The content type the image route serves `filename` as, or null if it doesn't serve it.
 * @param {string} filename
 * @returns {string | null}
 */
function sponsorImageType(filename) {
  if (typeof filename !== 'string') return null;
  const name = filename.toLowerCase();
  const extension = SERVED_EXTENSIONS.find((ext) => name.endsWith(`.${ext}`) && name.length > ext.length + 1);
  return extension ? SERVED_TYPES[extension] : null;
}

/**
 * Route handler for `/sponsor/image/:filename`.
 * @param {string} [dir]
 * @returns {import('express').RequestHandler}
 */
function sendSponsorImage(dir = SPONSOR_IMAGES_DIR) {
  return (req, res) => {
    const type = sponsorImageType(req.params.filename);
    const file = type ? resolveImage(dir, req.params.filename) : null;
    if (!file) {
      res.status(404).json({ error: 'Image not found' });
      return;
    }
    res.sendFile(file, { headers: { ...IMAGE_HEADERS, 'Content-Type': type } });
  };
}

function resolveImage(dir, filename) {
  try {
    const file = fileInDir(dir, filename);
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/**
 * Turn an uploaded data URL into a stored sponsor logo. Small PNG, JPEG and WebP
 * images are kept as they are, larger ones are resized and compressed; any other
 * image sharp can decode (GIF, SVG, …) is stored as PNG. Anything that isn't an
 * image is rejected.
 * @param {string} dataUrl `data:<type>;base64,<data>`
 * @param {string} [dir]
 * @returns {Promise<string | null>} the stored file name, or null if there is no usable image
 */
async function saveSponsorImage(dataUrl, dir = SPONSOR_IMAGES_DIR) {
  const image = await decodeSponsorImage(dataUrl, { anyFormat: true });
  if (!image) return null;

  const filename = `${crypto.randomUUID()}.${image.extension}`;
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, filename), image.buffer);
  return filename;
}

async function removeSponsorImage(filename, dir = SPONSOR_IMAGES_DIR) {
  await rm(fileInDir(dir, filename), { force: true });
}

/** By its first bytes, whatever type it claims. */
function isKeptFormat(input) {
  const start = input.toString('latin1', 0, 12);
  return start.startsWith('\x89PNG') || start.startsWith('\xff\xd8\xff') || (start.startsWith('RIFF') && start.endsWith('WEBP'));
}

/**
 * @param {string} dataUrl
 * @param {object} [options]
 * @param {boolean} [options.anyFormat] Also what isn't PNG, JPEG or WebP. Only for someone who has paid: a small SVG can
 * take minutes to draw
 * @returns {Promise<{ buffer: Buffer, extension: string } | null>}
 */
async function decodeSponsorImage(dataUrl, { anyFormat = false } = {}) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:[\w.+-]+\/[\w.+-]+(?:;[\w.+=-]+)*;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl.trim());
  if (!match) return null;

  const input = Buffer.from(match[1], 'base64');
  if (!input.length || input.length > MAX_IMAGE_BYTES || !(anyFormat || isKeptFormat(input))) return null;

  try {
    const { format, width, height } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    const small = Math.max(width, height) <= MAX_STORED_SIDE;
    const extension = KEPT_FORMATS[format];
    if (extension && small && input.length <= MAX_STORED_BYTES) {
      // metadata() reads only the header; decode every pixel so a truncated file isn't kept.
      await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).stats();
      return { buffer: input, extension };
    }
    if (!extension && small) {
      const png = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).png().toBuffer();
      if (png.length <= MAX_STORED_BYTES) return { buffer: png, extension: 'png' };
    }
    return { buffer: await shrink(input), extension: 'webp' };
  } catch {
    return null;
  }
}

/** Lower quality first and then fewer pixels, until it fits. WebP keeps transparency. */
async function shrink(input) {
  // Upright, because the orientation of a photo is stored beside its pixels and is lost here.
  const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize(MAX_STORED_SIDE, MAX_STORED_SIDE, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: info.channels };

  for (const side of [MAX_STORED_SIDE, 768, 512, 256]) {
    for (const quality of [90, 80, 65]) {
      const buffer = await sharp(data, { raw }).resize(side, side, { fit: 'inside', withoutEnlargement: true }).webp({ quality }).toBuffer();
      if (buffer.length <= MAX_STORED_BYTES) return buffer;
    }
  }
  throw new Error('The image can’t be made small enough');
}

module.exports = {
  SPONSOR_IMAGES_DIR,
  MAX_INPUT_PIXELS,
  isKeptFormat,
  decodeSponsorImage,
  saveSponsorImage,
  removeSponsorImage,
  sendSponsorImage,
  sponsorImageType,
};
