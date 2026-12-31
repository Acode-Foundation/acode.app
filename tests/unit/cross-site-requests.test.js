const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

const source = fs.readFileSync(path.resolve(__dirname, '../../server/main.js'), 'utf8');

/** From one text to the next, which both have to be there. */
function cut(from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`server/main.js has no ${start < 0 ? from : to}`);
  return source.slice(start, end);
}

const OTHER_SITE = { origin: 'https://evil.example', referer: 'https://evil.example/' };
let server;

beforeAll(async () => {
  const app = express();
  // The check of server/main.js, without the database and services that the rest of it needs.
  new Function(
    'app',
    `${cut('const SAFE_METHODS', 'const PLUGIN_ICONS')}
     ${cut('function isSameOriginRequest', 'async function main()')}
     ${cut('  // CSRF protection', '  app.use(cookieParser());')}`,
  )(app);
  app.use((_req, res) => res.sendStatus(204));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

/** Not with `fetch`, which doesn't let every header be set. */
function send(headers, { method = 'POST', route = '/api/pro-link' } = {}) {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port: server.address().port, path: route, method, headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject)
      .end();
  });
}

// Browsers send these to another site without asking it first, whatever follows the type.
it.each([
  'text/plain',
  'text/plain; application/json',
  'text/plain;charset=application/json',
  'multipart/form-data; boundary=application/json',
  'multipart/form-data; boundary=x',
  'application/x-www-form-urlencoded; x=application/json',
  '',
])('refuses a request of another site with the type "%s"', async (type) => {
  expect(await send({ ...OTHER_SITE, 'content-type': type })).toBe(403);
});

it('refuses a request without a type or an origin', async () => {
  expect(await send({})).toBe(403);
  expect(await send(OTHER_SITE, { method: 'DELETE' })).toBe(403);
});

it.each(['application/json', 'application/json; charset=utf-8', 'Application/JSON ;charset=UTF-8'])('accepts "%s"', async (type) => {
  // Such as from the app and the stores, which send no origin.
  expect(await send({ 'content-type': type })).toBe(204);
});

it('accepts a form of the site itself', async () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  expect(await send({ origin, 'content-type': 'multipart/form-data; boundary=x' })).toBe(204);
});
