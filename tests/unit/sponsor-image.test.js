import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const { decodeSponsorImage, saveSponsorImage, removeSponsorImage, sendSponsorImage, sponsorImageType } = require('../../server/lib/sponsorImage');

const pixel = { width: 2, height: 2, channels: 3, background: '#3499fe' };

async function dataUrl(type, buffer) {
  return `data:${type};base64,${buffer.toString('base64')}`;
}

async function image(format) {
  return sharp({ create: pixel })[format]().toBuffer();
}

it.each([
  ['png', 'image/png', 'png'],
  ['jpeg', 'image/jpeg', 'jpg'],
  ['webp', 'image/webp', 'webp'],
])('keeps %s logos as uploaded', async (format, type, extension) => {
  const buffer = await image(format);
  const decoded = await decodeSponsorImage(await dataUrl(type, buffer));
  expect(decoded.extension).toBe(extension);
  expect(decoded.buffer.equals(buffer)).toBe(true);
});

it('stores other images, including SVG, as PNG, but only if they are allowed', async () => {
  const gif = await dataUrl('image/gif', await image('gif'));
  const svg = await dataUrl('image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><script>alert(1)</script></svg>'));

  for (const upload of [gif, svg]) {
    expect(await decodeSponsorImage(upload)).toBeNull();
    const decoded = await decodeSponsorImage(upload, { anyFormat: true });
    expect(decoded.extension).toBe('png');
    expect((await sharp(decoded.buffer).metadata()).format).toBe('png');
  }
});

it('rejects uploads that are not images, whatever type they claim', async () => {
  const html = Buffer.from('<script>alert(document.domain)</script>');
  for (const upload of [
    await dataUrl('text/html', html),
    await dataUrl('image/png', html),
    'data:image/png;base64,',
    'data:image/png,not-base64',
    'not a data url',
    null,
    { toString: () => 'data:image/png;base64,AAAA' },
  ]) {
    expect(await decodeSponsorImage(upload)).toBeNull();
  }
});

it.each(['png', 'jpeg'])('rejects a %s whose header reads fine but whose pixels are cut off', async (format) => {
  const full = await sharp({ create: { width: 64, height: 64, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 30 } } })
    [format]()
    .toBuffer();
  const truncated = full.subarray(0, Math.floor(full.length / 2));

  expect((await sharp(truncated).metadata()).format).toBe(format);
  expect(await decodeSponsorImage(await dataUrl(`image/${format}`, truncated))).toBeNull();
  expect(await decodeSponsorImage(await dataUrl(`image/${format}`, full))).not.toBeNull();
});

it.each([
  ['noise, which compresses badly', { channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } }, 'jpeg', 1800],
  ['a transparent PNG', { channels: 4, background: { r: 52, g: 153, b: 254, alpha: 0.4 } }, 'png', 3000],
])('makes %s small enough to store', async (_name, create, format, size) => {
  const upload = await sharp({ create: { width: size, height: size / 2, ...create } })
    [format]()
    .toBuffer();
  const decoded = await decodeSponsorImage(await dataUrl(`image/${format}`, upload));
  const stored = await sharp(decoded.buffer).metadata();

  expect(decoded.extension).toBe('webp');
  expect(decoded.buffer.length).toBeLessThanOrEqual(512 * 1024);
  expect([stored.format, stored.width, stored.height]).toEqual(['webp', 1024, 512]);
  expect(stored.hasAlpha).toBe(format === 'png');
});

it('keeps a photo upright when it is resized', async () => {
  const photo = await sharp({ create: { ...pixel, width: 1600, height: 800 } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const { buffer } = await decodeSponsorImage(await dataUrl('image/jpeg', photo));
  const { width, height } = await sharp(buffer).metadata();
  expect([width, height]).toEqual([512, 1024]);
});

it('rejects a large image that is cut off', async () => {
  const full = await sharp({ create: { width: 2000, height: 2000, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 30 } } })
    .jpeg()
    .toBuffer();
  expect(await decodeSponsorImage(await dataUrl('image/jpeg', full.subarray(0, full.length / 2)))).toBeNull();
});

it('rejects images over the size limit', async () => {
  expect(await decodeSponsorImage(await dataUrl('image/png', Buffer.alloc(5 * 1024 * 1024 + 1)))).toBeNull();
});

it('writes stored logos under a random name with their real extension', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsor-images-'));
  try {
    const filename = await saveSponsorImage(await dataUrl('text/html', await image('png')), dir);
    expect(filename).toMatch(/^[0-9a-f-]{36}\.png$/);
    expect(fs.readdirSync(dir)).toEqual([filename]);
    expect(await saveSponsorImage(await dataUrl('text/html', Buffer.from('<p>hi</p>')), dir)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([filename]);
    await expect(removeSponsorImage('../outside.png', dir)).rejects.toThrow();
    await removeSponsorImage(filename, dir);
    await removeSponsorImage(filename, dir);
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('serves raster types stored by earlier uploads, never active content', () => {
  const served = {
    'a.png': 'image/png',
    'A.PNG': 'image/png',
    'a.jpg': 'image/jpeg',
    'a.jpeg': 'image/jpeg',
    'a.webp': 'image/webp',
    'a.gif': 'image/gif',
    'a.avif': 'image/avif',
    'a.bmp': 'image/bmp',
    'a.x-icon': 'image/x-icon',
    'a.vnd.microsoft.icon': 'image/x-icon',
    'a.tiff': 'image/tiff',
    'a.heic': 'image/heic',
  };
  for (const [name, type] of Object.entries(served)) expect(sponsorImageType(name)).toBe(type);
  for (const name of ['a.html', 'a.svg', 'a.svg+xml', 'a.png.html', 'a.js', 'a.xml', 'png', '.png', 'a.icon', null])
    expect(sponsorImageType(name)).toBeNull();
});

describe('sponsor image route', () => {
  let dir;
  let server;
  let base;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sponsor-route-'));
    const app = express();
    // Like the real route, which sits behind sponsorImageLimiter.
    app.get('/sponsor/image/:filename', rateLimit({ windowMs: 60_000, limit: 5 }), sendSponsorImage(dir));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/sponsor/image/`;
  });

  afterEach(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps serving an existing AVIF logo, as an image that cannot run script', async () => {
    const avif = await image('avif');
    fs.writeFileSync(path.join(dir, 'legacy.avif'), avif);

    const res = await fetch(`${base}legacy.avif`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/avif');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(Buffer.from(await res.arrayBuffer()).equals(avif)).toBe(true);
  });

  it('stops serving once the rate limit is reached', async () => {
    fs.writeFileSync(path.join(dir, 'logo.png'), await image('png'));
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await fetch(`${base}logo.png`)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it('refuses active content, missing files and paths outside the folder', async () => {
    fs.writeFileSync(path.join(dir, 'planted.html'), '<script>alert(1)</script>');
    fs.writeFileSync(path.join(dir, 'planted.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    fs.writeFileSync(path.join(path.dirname(dir), `${path.basename(dir)}-outside.png`), 'x');

    for (const name of ['planted.html', 'planted.svg', 'missing.png', `..%2F${path.basename(dir)}-outside.png`]) {
      expect((await fetch(`${base}${name}`)).status).toBe(404);
    }
    fs.rmSync(path.join(path.dirname(dir), `${path.basename(dir)}-outside.png`), { force: true });
  });
});
