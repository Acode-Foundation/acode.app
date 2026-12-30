import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import serverCopy from './fixtures/serverCopy.cjs';

// Not imported, so that they share one copy of the module, like on the server.
const createLog = require('../../server/lib/log');
const { newestLine, openLogDb, pruneLines, readLines, saveLines } = require('../../server/lib/logDb');
const { createRecorder } = require('../../server/lib/logRecorder');

const START = Date.UTC(2026, 11, 29, 12, 0, 0);
const DAY = 86400000;
const DEBUG = 0;
const INFO = 1;
const WARN = 2;
const ERROR = 3;
let db;
let folder;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-log-'));
  db = openLogDb(path.join(folder, 'logs.sqlite3'));
});
afterEach(() => {
  db.close();
  fs.rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const line = (message, { level = INFO, time = START, details = '', stack = '', area = 'test' } = {}) => ({
  level,
  area,
  message,
  details,
  stack,
  firstAt: time,
  lastAt: time,
  count: 1,
});
const read = async (filter = {}, limit = 100) => (await readLines(db, filter, limit)).lines;
const messages = async (filter, limit) => (await read(filter, limit)).map(({ message }) => message);
const sizes = () =>
  db
    .prepare('SELECT level, (SELECT SUM(size) FROM log WHERE log.level=log_size.level) AS real, bytes FROM log_size')
    .all()
    .map(({ real, bytes }) => bytes - (real ?? 0));

describe('a line', () => {
  const log = createLog('store');
  let print;
  const printed = () => print.mock.calls.map(([text]) => text);
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 29, 21, 3, 28), toFake: ['Date'] });
    print = vi.spyOn(console, 'log').mockImplementation(() => {});
    for (const method of ['warn', 'error']) vi.spyOn(console, method).mockImplementation((...values) => print(...values));
  });

  it('has the time, level, area, message and details in columns', () => {
    log.info('Purchase acknowledged', { product: 'plugin_123' });
    log.warn('Price changed', { from: 10, to: 20, note: 'a "new" one', nothing: undefined, empty: '' });
    log.error('Purchase not saved', { error: 'no price', user: 7 });
    log.info('100% of %s');
    expect(printed()).toEqual([
      '2026-12-29 21:03:28 INFO  store    Purchase acknowledged  product=plugin_123',
      '2026-12-29 21:03:28 WARN  store    Price changed  from=10 to=20 note="a \\"new\\" one"',
      '2026-12-29 21:03:28 ERROR store    Purchase not saved  error="no price" user=7',
      '2026-12-29 21:03:28 INFO  store    100% of %s',
    ]);
  });

  it('says why something failed and where, without secrets', () => {
    const error = new TypeError('fetch failed for ann@example.com', { cause: new Error('connect ECONNREFUSED 10.0.0.1') });
    error.config = { headers: { Authorization: 'Bearer abc' } };
    log.error('Mail not sent', { error });
    const [text, ...stack] = printed()[0].split('\n');
    expect(text).toContain('error="TypeError: fetch failed for [email] (connect ECONNREFUSED [ip])"');
    expect(stack[0]).toMatch(/^ {4,}at .*tests\/unit\/log\.test\.js:\d+/);
    expect(printed()[0]).not.toMatch(/ann@|Bearer/);
    expect(printed()[0]).not.toContain(process.cwd());
  });

  it('takes no text of a message for a place', () => {
    const error = new Error(`Bad name\n${'    at fake (server/pay.js:1:1)\n'.repeat(400)}`);
    log.error('Refused', { error });
    const [, ...stack] = printed()[0].split('\n');
    expect(stack[0]).toContain('log.test.js');
    expect(stack.join('')).not.toContain('fake');
  });

  it('says only once where an error happened, also if its caller logs it too', () => {
    const error = new Error('No such column');
    log.error('Query failed', { error });
    log.error('Order not saved', { error });
    expect(printed()[0]).toContain('\n');
    expect(printed()[1]).toMatch(/ERROR store {4}Order not saved {2}error="Error: No such column"$/);
  });

  it('hides secrets in an error that has quotes, and values by their name', () => {
    log.warn('Refused', { error: new Error('{"password":"p w","a":1}'), token: 'abc' });
    expect(printed()[0]).not.toMatch(/p w|abc/);
  });

  it('can’t be faked by what it is about', () => {
    log.warn('Refused', { agent: 'x\n2026-12-29 21:03:28 ERROR store    Fake\u2028\x1b[31mred\u202e' });
    log.info('Name\r\n2026-12-29 21:03:28 ERROR store    Fake');
    for (const text of printed()) expect(text).not.toMatch(/[\p{Cc}\p{Cf}\u2028]/u);
  });

  it('is short, whatever it is given', () => {
    const start = performance.now();
    log.error('x'.repeat(1e6), { error: new Error('y'.repeat(1e6)), object: { list: Array.from({ length: 1e5 }, (_, i) => i), self: log } });
    expect(performance.now() - start).toBeLessThan(100);
    expect(printed()[0].length).toBeLessThan(5000);
  });

  it('never breaks what it is about', () => {
    print.mockImplementation(() => {
      throw new Error('EPIPE');
    });
    expect(() => log.error('No output')).not.toThrow();
    expect(() => log.info('Bad value', { error: { toString: null }, value: Symbol('x') })).not.toThrow();
  });

  it('is not even formatted if its level is off', () => {
    const getter = vi.fn();
    log.debug('Details', Object.defineProperty({}, 'value', { enumerable: true, get: getter }));
    expect(getter).not.toHaveBeenCalled();
    expect(printed()).toEqual([]);
  });
});

describe('the file', () => {
  it('keeps equal lines of ten minutes as one, which moves to the top', async () => {
    saveLines(db, [line('Again'), line('Other')]);
    saveLines(db, [line('Again', { time: START + 60000 }), line('Again', { details: 'user=1' })]);
    saveLines(db, [line('Again', { time: START + 11 * 60000 })]);
    const lines = await read();
    expect(lines.map(({ message, details, count }) => [message, details, count])).toEqual([
      ['Again', '', 1],
      ['Again', 'user=1', 1],
      ['Again', '', 2],
      ['Other', '', 1],
    ]);
    expect(lines[2]).toMatchObject({ level: 'info', firstAt: START, lastAt: START + 60000 });
    expect(sizes()).toEqual([0]);
  });

  it('finds lines by level, area, time and text, page by page', async () => {
    saveLines(db, [
      line('First', { level: ERROR, stack: 'at server/lib/x.js:1' }),
      line('Second', { area: 'cron', time: START + 1000 }),
      line('Third 100%', { level: WARN, details: 'plugin=a_b', time: START + 2000 }),
      line('Fourth', { details: 'plugin=aXb', time: START + 3000 }),
    ]);
    expect(await messages({ level: 'error' })).toEqual(['First']);
    expect(await messages({ area: 'cron' })).toEqual(['Second']);
    expect(await messages({ from: START + 1000, to: START + 2000 })).toEqual(['Third 100%', 'Second']);
    expect(await messages({ text: 'A_B' })).toEqual(['Third 100%']);
    expect(await messages({ text: '0%' })).toEqual(['Third 100%']);
    expect(await messages({ text: 'x.js' })).toEqual(['First']);
    const { lines, more } = await readLines(db, {}, 3);
    expect(more).toBe(true);
    expect(await readLines(db, { before: lines.at(-1).id }, 3)).toMatchObject({ lines: [{ message: 'First' }], more: false });
    expect(await messages({ after: lines[1].id })).toEqual(['Fourth']);
    expect(newestLine(db)).toBe(lines[0].id);
  });

  it('reads past everything that does not match', async () => {
    saveLines(db, [line('Needle'), ...Array.from({ length: 5000 }, (_, i) => line(`Hay ${i}`))]);
    expect(await messages({ text: 'needle' })).toEqual(['Needle']);
    expect(await messages({ text: 'nowhere' })).toEqual([]);
  });

  it('deletes old lines, each level after its own time', async () => {
    const levels = [DEBUG, INFO, WARN, ERROR];
    for (const days of [31, 8, 2, 0])
      saveLines(
        db,
        levels.map((level) => line(`${days} days`, { level, time: START - days * DAY })),
      );
    pruneLines(db, START);
    expect((await read()).map(({ level, message }) => `${level} ${message}`).sort()).toEqual([
      'debug 0 days',
      'error 0 days',
      'error 2 days',
      'error 8 days',
      'info 0 days',
      'info 2 days',
      'warn 0 days',
      'warn 2 days',
      'warn 8 days',
    ]);
    expect(sizes()).toEqual([0, 0, 0, 0]);
  });
});

describe('the recorder', () => {
  let time;
  let warnings;
  let recorder;
  const entry = (message, level = INFO) => ({ ...line(message, { level }), time });
  const create = (getDb = () => db) => {
    recorder = createRecorder({ getDb, now: () => time, warn: (message, details) => warnings.push([message, details]) });
  };
  beforeEach(() => {
    time = START;
    warnings = [];
    create();
  });

  it('saves what was collected once a second, equal lines together', async () => {
    for (let i = 0; i < 3; i += 1) recorder.add(entry('Again'));
    expect(await read()).toEqual([]);
    recorder.tick();
    recorder.tick();
    expect(await read()).toMatchObject([{ message: 'Again', count: 3 }]);
  });

  it('skips what is too much for a minute, per level, and says how much', () => {
    for (let i = 0; i < 700; i += 1) recorder.accepts(INFO);
    expect(recorder.accepts(INFO)).toBe(false);
    expect(recorder.accepts(ERROR)).toBe(true);
    recorder.tick();
    expect(warnings).toEqual([]);
    time += 60000;
    // Also while new lines keep coming.
    expect(recorder.accepts(INFO)).toBe(true);
    recorder.tick();
    recorder.tick();
    expect(warnings).toEqual([['Log lines were skipped, too many at once', { lines: 101 }]]);
    // Nor are they forgotten when the process ends before that.
    for (let i = 0; i < 602; i += 1) recorder.accepts(INFO);
    recorder.finish();
    expect(warnings.at(-1)[1]).toEqual({ lines: 3 });
  });

  it('keeps lines while the file can’t be written, says so once, and has room for errors', async () => {
    let broken = true;
    create(() => {
      if (broken) throw new Error('disk full');
      return db;
    });
    for (let i = 0; i < 3000; i += 1) recorder.add(entry(`Info ${i}`));
    for (let i = 0; i < 20; i += 1) recorder.add(entry(`Error ${i}`, ERROR));
    for (let i = 0; i < 20; i += 1) recorder.tick();
    expect(warnings).toHaveLength(1);
    broken = false;
    recorder.tick();
    expect(await read({ level: 'error' })).toHaveLength(20);
    expect(await read({ level: 'info' }, 5000)).toHaveLength(1000);
  });
});

describe('processes', () => {
  const worker = path.resolve(__dirname, 'fixtures/logWorker.cjs');
  // Not with the environment of the shell, which can turn off warnings.
  const run = (...args) =>
    promisify(execFile)(process.execPath, [worker, copy.root, ...args], { env: { PATH: process.env.PATH } }).catch((error) => error);
  const file = () => path.join(copy.root, 'data/logs.sqlite3');
  let copy;
  let saved;
  beforeAll(() => {
    copy = serverCopy();
  });
  afterAll(() => copy.remove());
  beforeEach(() => {
    for (const end of ['', '-wal', '-shm']) fs.rmSync(file() + end, { force: true });
  });
  afterEach(() => {
    saved?.close();
    saved = undefined;
  });
  const readFile = async () => {
    saved = openLogDb(file());
    return (await readLines(saved, {}, 5000)).lines;
  };

  it('of several workers save to one file, and nothing is lost when they exit', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((name) => run('many', name)));
    const lines = await readFile();
    const same = lines.filter(({ message }) => message === 'Same everywhere');
    expect(same.reduce((total, { count }) => total + count, 0)).toBe(800);
    expect(lines.filter(({ message }) => message === 'Only here')).toHaveLength(800);
    expect(saved.pragma('auto_vacuum', { simple: true })).toBe(2);
  });

  it.each([
    ['crash', 'Worker crashed', 'Error: Out of paper for [email]', 1],
    ['reject', 'Worker crashed', 'Error: Nobody waits for this', 1],
    // Its listener keeps the process running.
    ['pm2', 'Promise not handled', 'Error: Nobody waits for this'],
  ])('save why they fail (%s)', async (action, message, reason, exitCode) => {
    expect((await run(action)).code).toBe(exitCode);
    const [last] = await readFile();
    expect(last).toMatchObject({ level: 'error', area: 'server', message, details: `error="${reason}"` });
    expect(last.stack).toContain('logWorker.cjs');
  });

  it.each(['SIGINT', 'SIGTERM'])('save what is left and stop on %s as before', async (signal) => {
    const child = spawn(process.execPath, [worker, copy.root, 'signal']);
    await new Promise((resolve) => child.stdout.on('data', (data) => `${data}`.includes('ready') && resolve()));
    child.kill(signal);
    expect(await new Promise((resolve) => child.on('exit', (_code, by) => resolve(by)))).toBe(signal);
    const lines = await readFile();
    expect(lines.map(({ message }) => message)).toEqual(['Worker stopped', 'Before the signal']);
  });

  it('save what packages print', async () => {
    const { stdout, stderr } = await run('packages');
    expect(stdout).toMatch(/INFO {2}console {2}Hello world \{ deep: \{ deeper: \[Object\] \} \}\n/);
    expect(stderr).toContain('Not sent:  error="Error: No route"');
    const lines = await readFile();
    expect(lines.every(({ area }) => area === 'console')).toBe(true);
    // Nothing for the empty line.
    expect(lines.map(({ level, message }) => `${level} ${message}`).reverse()).toEqual([
      'info Hello world { deep: { deeper: [Object] } }',
      'error Not sent:',
      'info Port: undefined',
      'error Error: Upload failed for b',
      'error Error',
      // Never thrown into the package that logs it.
      'error Odd: Error that can’t be described',
      'error Odd:',
    ]);
  });

  it('save warnings of Node as warnings, not as errors', async () => {
    await run('warning');
    const lines = await readFile();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', area: 'console' });
    expect(lines[0].message).toContain('DeprecationWarning: This is old');
  });

  it('that are scripts only print', async () => {
    const { stdout } = await run('script');
    expect(stdout).toContain('Only printed');
    expect(fs.existsSync(file())).toBe(false);
  });
});
