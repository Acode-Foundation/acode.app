import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

const { CRC32C } = require('@google-cloud/storage');
const JsZip = require('jszip');

const worker = path.resolve(__dirname, 'fixtures/reportWorker.cjs');
const NAME = 'sales/salesreport_202612.zip';
let server;
let zip;
let checksum;
let items;
let requests;
// Answers a request for the file in place of the report, if it returns true.
let answer;

// In a process of its own with a storage server on this machine, because the warning comes from the real package and streams.
async function download(...args) {
  // Not with the environment of the shell: a proxy or a debug mode would change what happens.
  const env = { PATH: process.env.PATH, STORAGE_EMULATOR_HOST: `http://127.0.0.1:${server.address().port}` };
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [worker, ...args], { env });
  return { ...JSON.parse(stdout), logged: stderr };
}

beforeEach(async () => {
  zip = await new JsZip()
    .file('salesreport_202612.csv', 'Order Number,SKU ID\nGPA.1,plugin_1\nGPA.2,plugin_2\n')
    // More than 64 KB, so that it arrives in parts: a response that arrives at once gets fewer listeners and no warning.
    .file('padding', randomBytes(300_000))
    .generateAsync({ type: 'nodebuffer' });
  const crc = new CRC32C();
  crc.update(zip);
  checksum = crc.toString();
  items = [{ name: NAME, bucket: 'reports' }];
  requests = [];
  answer = () => false;
  server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    requests.push(decodeURIComponent(pathname));
    if (searchParams.get('alt') !== 'media') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ items: items.filter(({ name }) => name.startsWith(searchParams.get('prefix'))) }));
      return;
    }
    if (answer(res)) return;
    res.writeHead(200, { 'content-type': 'application/zip', 'x-goog-hash': `crc32c=${checksum}`, 'x-goog-stored-content-encoding': 'identity' });
    res.end(zip);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterEach(() => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
});

function sendPart(res, headers, then) {
  res.writeHead(200, headers).write(zip.subarray(0, 100_000), then);
  return true;
}

describe('downloading a report of Google', () => {
  it('reads its rows without a warning of a leak', async () => {
    const { rows, warnings } = await download();
    expect(rows).toEqual([
      { 'Order Number': 'GPA.1', 'SKU ID': 'plugin_1' },
      { 'Order Number': 'GPA.2', 'SKU ID': 'plugin_2' },
    ]);
    expect(warnings).toEqual([]);
    expect(requests.at(-1)).toContain(NAME);
  });

  it('refuses data with a wrong checksum', async () => {
    checksum = 'AAAAAA==';
    expect(await download()).toMatchObject({ error: 'CONTENT_DOWNLOAD_MISMATCH' });
  });

  // The worker has no listener for unhandled rejections, so one would end it.
  it.each([
    ['is busy', (res) => res.writeHead(503).end('Busy')],
    ['closes the connection', (res) => res.destroy()],
    ['breaks off in the middle', (res) => sendPart(res, { 'content-length': zip.length }, () => res.destroy())],
    ['breaks off in the middle of an answer of unknown length', (res) => sendPart(res, {}, () => res.destroy())],
  ])('tries again when Google %s', { timeout: 20_000 }, async (_what, fail) => {
    let failures = 0;
    answer = (res) => failures++ === 0 && Boolean(fail(res));
    const { rows, warnings } = await download();
    expect(rows).toHaveLength(2);
    expect(warnings).toEqual([]);
    expect(failures).toBe(2);
  });

  it('does not try again when the report is refused', async () => {
    answer = (res) => Boolean(res.writeHead(403).end('No access'));
    expect(await download()).toMatchObject({ error: 403 });
    expect(requests).toHaveLength(2);
  });

  it.each([
    ['before the file', () => true],
    ['in the middle of the file', (res) => sendPart(res, { 'content-length': zip.length })],
  ])('gives up when Google stops answering %s', async (_when, stall) => {
    answer = stall;
    expect(await download('1500')).toMatchObject({ error: 'Google did not send the report sales/salesreport_202612 in time' });
    expect(requests).toHaveLength(2);
  });

  // The worker has no listener for unhandled rejections, so one would end it.
  it('is not ended by an answer after the time limit', async () => {
    let answered = false;
    answer = (res) => {
      setTimeout(() => {
        answered = res.writable;
        res.writeHead(200, { 'content-type': 'application/zip' }).end(zip);
      }, 2000);
      return true;
    };
    expect(await download('1500', '1500')).toMatchObject({ error: expect.stringContaining('in time'), warnings: [] });
    expect(answered).toBe(true);
  });

  it('closes the connection at the time limit', async () => {
    const closed = vi.fn();
    answer = (res) => sendPart(res.on('close', closed), { 'content-length': zip.length });
    const done = download('1500', '1500');
    await vi.waitFor(() => expect(closed).toHaveBeenCalled(), { timeout: 4000, interval: 50 });
    // The worker is still there, so that wasn't its end.
    expect(await Promise.race([done, 'running'])).toBe('running');
    await done;
  });

  it('reads only the first of several files, and says so', async () => {
    items.push({ name: NAME.replace('.zip', '-2.zip'), bucket: 'reports' });
    const { rows, logged } = await download();
    expect(rows).toHaveLength(2);
    expect(logged).toContain('only the first is read');
  });

  it('says when the report is missing', async () => {
    items = [];
    expect(await download()).toMatchObject({ rows: [], missing: true });
  });
});
