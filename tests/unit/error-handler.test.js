import path from 'node:path';
import express from 'express';

const emptyBody = require('../../server/lib/emptyBody');
const errorHandler = require('../../server/lib/errorHandler');
const { sendPublicAsset } = require('../../server/lib/publicAssets');

let server;
let logged;

beforeEach(async () => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.use(emptyBody);
  app.post('/fields', (req, res) => {
    const { id } = req.body;
    res.send({ id: id ?? null });
  });
  app.get('/plugin/:id', (_req, res) => res.send('Plugin'));
  app.post('/order', (_req, res) => res.send('Order'));
  app.get('/google', async () => {
    throw Object.assign(new Error('Invalid credentials of the service account'), { status: 401 });
  });
  app.get('/decode', () => decodeURIComponent('%c0'));
  app.get('/missing-file', (req, res, next) => sendPublicAsset(req, res, path.join(__dirname, 'missing.js'), next));
  app.get('/upload', () => {
    throw new Error('Unexpected end of form');
  });
  app.get('*path', (_req, res) => res.send('Page'));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

async function send(url, options) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, options);
  const text = await res.text();
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text };
}

const post = (body, type = 'application/json') => send('/order', { method: 'POST', headers: { 'Content-Type': type }, body });

describe('a request that Express refuses', () => {
  it.each(['/%c0', '/%', '/plugin/%c0', '/a/b/%c0%af'])('is a bad request if the URL %s can not be decoded', async (url) => {
    expect(await send(url)).toEqual({ status: 400, body: { error: 'Bad Request' } });
    expect(logged).not.toHaveBeenCalled();
  });

  it('is a bad request if the body is not JSON, and nothing repeats the body', async () => {
    expect(await post('{"password":hunter2}')).toEqual({ status: 400, body: { error: 'Bad Request' } });
    expect(logged).not.toHaveBeenCalled();
  });

  it('keeps the status of a body that is too large or has an unknown charset', async () => {
    expect(await post(JSON.stringify({ text: 'x'.repeat(2000) }))).toEqual({ status: 413, body: { error: 'Payload Too Large' } });
    expect(await post('{}', 'application/json; charset=nope')).toEqual({ status: 415, body: { error: 'Unsupported Media Type' } });
    expect(logged).not.toHaveBeenCalled();
  });

  it('says that an upload was interrupted', async () => {
    expect(await send('/upload')).toEqual({ status: 400, body: { error: 'Upload was interrupted. Please try again.' } });
  });
});

describe('an error of the server', () => {
  it.each([
    ['another service refused our request', '/google'],
    ['our own code can not decode something', '/decode'],
    ['a file of the site is missing', '/missing-file'],
  ])('is logged with its request and stays a 500 if %s', async (_name, url) => {
    expect(await send(`${url}?name=someone`)).toEqual({ status: 500, body: { error: 'Internal server error' } });
    expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`ERROR server   Request failed  request="GET ${url}" error=`));
  });
});

it('leaves valid requests alone', async () => {
  expect(await send('/%C3%A9')).toEqual({ status: 200, body: 'Page' });
  expect(await post('{"id":1}')).toEqual({ status: 200, body: 'Order' });
});

it('gives a request without a body an empty one, so that handlers can read its fields', async () => {
  expect(await send('/fields', { method: 'POST' })).toEqual({ status: 200, body: { id: null } });
  expect(await send('/fields', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'id=1' })).toEqual({
    status: 200,
    body: { id: null },
  });
  expect(await send('/fields', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"id":"a"}' })).toEqual({
    status: 200,
    body: { id: 'a' },
  });
});
