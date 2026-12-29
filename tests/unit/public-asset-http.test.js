const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const errorHandler = require('../../server/lib/errorHandler');
const { sendPublicAsset } = require('../../server/lib/publicAssets');

let directory;
let server;
let base;
/** Called with every request before its file is sent. */
let beforeSend = () => {};
const passedOn = vi.fn();
const content = Buffer.from('0123456789');

beforeAll(async () => {
  // A hidden folder, such as `.claude` above a worktree, must not keep the files of the site from being sent.
  directory = fs.mkdtempSync(path.join(os.tmpdir(), '.acode-asset-http-'));
  for (const name of ['demo.1234abcd.mp4', 'main.js']) fs.writeFileSync(path.join(directory, name), content);
  const app = express();
  app.get('/:name', (req, res, next) => {
    beforeSend(req, res);
    sendPublicAsset(req, res, path.join(directory, path.basename(req.params.name)), (error) => {
      passedOn(error);
      next(error);
    });
  });
  // Use the same error middleware as server/main.js without starting the app
  // or importing its database, migrations, credentials, or external services.
  app.use(errorHandler);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(directory, { recursive: true, force: true });
});

afterEach(() => {
  beforeSend = () => {};
  passedOn.mockClear();
  vi.restoreAllMocks();
});

function get(name, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get(`${base}/${name}`, { headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      })
      .on('error', reject);
  });
}

it.each(['demo.1234abcd.mp4', 'main.js'])('preserves a valid byte range for %s', async (name) => {
  const res = await get(name, { Range: 'bytes=2-5' });
  expect(res.status).toBe(206);
  expect(res.headers['content-range']).toBe('bytes 2-5/10');
  expect(res.headers['content-length']).toBe('4');
  expect(res.headers['content-encoding']).toBeUndefined();
  expect(res.body).toBe('2345');
});

it.each(['demo.1234abcd.mp4', 'main.js'])('returns an empty 416, not a JSON 500, for an unsatisfiable range on %s', async (name) => {
  const res = await get(name, { Range: 'bytes=99999-99999' });
  expect(res.status).toBe(416);
  expect(res.headers['content-range']).toBe('bytes */10');
  expect(res.headers['content-encoding']).toBeUndefined();
  expect(res.body).toBe('');
});

it('retains response revalidation with the application middleware installed', async () => {
  const first = await get('demo.1234abcd.mp4');
  expect(first.status).toBe(200);
  expect(first.body).toBe(content.toString());
  expect(first.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  const cached = await get('demo.1234abcd.mp4', { 'If-None-Match': first.headers.etag });
  expect(cached.status).toBe(304);
  expect(cached.body).toBe('');
});

describe('a browser that leaves before it has the whole file', () => {
  let logged;
  beforeEach(() => {
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  /** The error that `sendFile` reports for the next request, after it was handled. */
  const reported = (onRequest = () => {}) =>
    new Promise((resolve) => {
      beforeSend = (req, res) => {
        const { sendFile } = res;
        res.sendFile = (name, options, done) =>
          sendFile.call(res, name, options, (error) => {
            done(error);
            resolve(error);
          });
        onRequest(req, res);
      };
    });

  it('is not an error of the server before the answer starts', async () => {
    const error = reported((req) => req.socket.destroy());
    await expect(get('main.js')).rejects.toThrow();
    expect(await error).toMatchObject({ code: 'ECONNABORTED' });
    expect(passedOn).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('is not an error of the server if the connection times out', async () => {
    const timeout = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' });
    const error = reported((req, res) => res.once('pipe', () => req.socket.destroy(timeout)));
    await expect(get('main.js')).rejects.toThrow();
    expect(await error).toBe(timeout);
    expect(passedOn).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('is not an error of the server while the file is sent', async () => {
    // Too large for the buffers of a connection that nobody reads.
    fs.writeFileSync(path.join(directory, 'large.1234abcd.mp4'), Buffer.alloc(20 * 1024 * 1024));
    const error = reported();
    const status = await new Promise((resolve, reject) => {
      const request = http.get(`${base}/large.1234abcd.mp4`, (res) => {
        resolve(res.statusCode);
        request.destroy();
      });
      request.on('error', reject);
    });
    expect(status).toBe(200);
    expect(await error).toBeInstanceOf(Error);
    expect(passedOn).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('is not mixed up with a file that can not be read', async () => {
    expect((await get('gone.1234abcd.mp4')).status).toBe(500);
    expect(passedOn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'ENOENT' }));
    expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Request failed'));
  });
});

it('delegates errors after headers are sent instead of attempting a second response', () => {
  const error = new Error('Interrupted stream');
  const next = vi.fn();
  const res = { headersSent: true, status: vi.fn() };
  errorHandler(error, {}, res, next);
  expect(next).toHaveBeenCalledExactlyOnceWith(error);
  expect(res.status).not.toHaveBeenCalled();
});
