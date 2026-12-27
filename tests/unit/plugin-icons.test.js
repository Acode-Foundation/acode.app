const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const sharp = require('sharp');
const { ICON_SIZES, sendPluginIcon } = require('../../server/lib/pluginIcons');
const { fileInDir } = require('../../server/lib/pluginScanner');
const { pluginIconLimiter } = require('../../server/lib/rateLimits');

let directory;
let server;
let url;
const file = (name) => path.join(directory, name);

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-icons-test-'));
  const icon = (width, height) => sharp({ create: { width, height, channels: 4, background: '#3499fe' } }).png();
  await Promise.all([icon(1024, 1024).toFile(file('large')), icon(1000, 500).toFile(file('wide'))]);
  const noise = { type: 'gaussian', mean: 128, sigma: 60 };
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#000', noise } })
    .webp({ quality: 5 })
    .toFile(file('tiny'));
  fs.writeFileSync(file('drawing'), "<svg xmlns='http://www.w3.org/2000/svg' width='900' height='900'/>");
  fs.writeFileSync(file('broken'), 'not an image');
  const app = express();
  // Like the route in server/main.js.
  app.get('/:name', pluginIconLimiter, (req, res) => sendPluginIcon(req, res, fileInDir(directory, req.params.name)));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => {
  server.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function get(name) {
  const response = await fetch(`${url}/${name}`);
  return { response, body: Buffer.from(await response.arrayBuffer()) };
}

it('offers the same sizes to the website as the server makes', async () => {
  const client = await import('../../client/lib/pluginIcon');
  expect(client.ICON_SIZES).toEqual(ICON_SIZES);
  expect(client.pluginIcon('a b', 96)).toEqual({
    src: '/plugin-icon/a%20b?size=96',
    srcset: '/plugin-icon/a%20b?size=96 1x, /plugin-icon/a%20b?size=192 2x, /plugin-icon/a%20b?size=288 3x',
  });
  expect(client.pluginIcon('a', 28).srcset).toBe('/plugin-icon/a?size=96 1x');
});

it.each([
  ['large', 192, 192],
  ['wide', 192, 96],
])('makes the %s icon smaller and keeps its shape', async (name, width, height) => {
  const { response, body } = await get(`${name}?size=192`);
  expect(response.headers.get('content-type')).toBe('image/webp');
  expect(await sharp(body).metadata()).toMatchObject({ format: 'webp', width, height });
  // `fetch` asks for a new copy whenever it sends this header.
  const headers = { 'If-None-Match': response.headers.get('etag') };
  const again = await new Promise((resolve) => http.get(`${url}/${name}?size=192`, { headers }, (res) => resolve(res.resume())));
  expect(again.statusCode).toBe(304);
});

it('keeps a photo upright that is stored lying on its side', async () => {
  const photo = sharp({ create: { width: 400, height: 200, channels: 3, background: '#3499fe' } });
  await photo.withMetadata({ orientation: 6 }).jpeg().toFile(file('photo'));
  const { body } = await get('photo?size=96');
  expect(await sharp(body).metadata()).toMatchObject({ width: 48, height: 96 });
});

it('makes few icons at once, and sends the original while too many wait', async () => {
  const names = Array.from({ length: 230 }, (_, index) => `many${index}`);
  for (const name of names) fs.copyFileSync(file('large'), file(name));
  const read = fs.promises.readFile;
  let running = 0;
  let most = 0;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const reads = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (name) => {
    most = Math.max(most, ++running);
    await held;
    const content = await read(name);
    running--;
    return content;
  });
  const types = [];
  const send = (name) =>
    new Promise((resolve, reject) => {
      const done = (type) => {
        types.push(type);
        resolve(type);
      };
      const res = { set: () => res, type: () => res, send: () => done('small'), sendFile: () => done('original') };
      sendPluginIcon({ query: { size: '96' } }, res, file(name)).catch(reject);
    });
  const all = names.map(send);
  // Two are made and 200 wait.
  await vi.waitFor(() => expect(types).toHaveLength(28));
  expect(types).not.toContain('small');
  release();
  const sent = await Promise.all(all);
  expect(sent.filter((type) => type === 'small')).toHaveLength(202);
  expect(most).toBe(2);
  // Those are not remembered as better, and the places are free again.
  expect(await send(names[sent.indexOf('original')])).toBe('small');
  reads.mockRestore();
});

it('has a limit that long lists of icons stay far below', async () => {
  const { response } = await get('large?size=96');
  expect(response.headers.get('ratelimit-policy')).toContain('q=3000; w=60');
});

it('sends a new icon after an update', async () => {
  fs.copyFileSync(file('large'), file('updated'));
  const before = await get('updated?size=96');
  fs.copyFileSync(file('wide'), file('updated'));
  const after = await get('updated?size=96');
  expect((await sharp(before.body).metadata()).height).toBe(96);
  expect((await sharp(after.body).metadata()).height).toBe(48);
});

it.each(['large', 'large?size=5000', 'large?size=abc', 'large?size=96&size=96', 'drawing?size=96', 'broken?size=96', 'tiny?size=96'])(
  'sends the original for %s',
  async (name) => {
    const { response, body } = await get(name);
    expect(response.status).toBe(200);
    expect(body).toEqual(fs.readFileSync(file(name.split('?')[0])));
  },
);
