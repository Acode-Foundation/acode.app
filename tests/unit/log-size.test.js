import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Not imported, so that they share one copy of the module, like on the server.
const { LIMITS, openLogDb, pruneLines, readLines, saveLines } = require('../../server/lib/logDb');

const START = Date.UTC(2026, 11, 29, 12, 0, 0);
const DAY = 86400000;
const [DEBUG, INFO, WARN, ERROR] = LIMITS.keys();
const line = (message, level) => ({ level, area: 'test', message, details: '', stack: '', firstAt: START, lastAt: START, count: 1 });

// In a file of its own, because it writes more than 100 MB and takes a while.
it('stays below 100 MB, gives space back, and never lets info push out errors', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-log-'));
  const file = path.join(folder, 'logs.sqlite3');
  const db = openLogDb(file);
  const size = () => ['', '-wal'].reduce((total, end) => total + (fs.existsSync(file + end) ? fs.statSync(file + end).size : 0), 0);
  saveLines(db, [line('The one that matters', ERROR)]);
  let largest = 0;
  const fill = (level, text) => {
    const rows = 2000;
    for (let written = 0; written < LIMITS[level].bytes * 1.2; written += rows * (text.length + 150)) {
      saveLines(
        db,
        Array.from({ length: rows }, () => line(`${randomUUID()} ${text}`, level)),
      );
      for (let i = 0; i < 60; i += 1) pruneLines(db, START);
      largest = Math.max(largest, size());
    }
  };
  // Only one or two of the long ones fit on a page of the file.
  fill(DEBUG, 'x'.repeat(2000));
  fill(INFO, 'Short texts need the most space besides them');
  fill(WARN, 'x'.repeat(1300));
  expect((await readLines(db, { level: 'error' }, 5)).lines).toMatchObject([{ message: 'The one that matters' }]);
  fill(ERROR, 'x'.repeat(2000));
  expect(largest).toBeLessThan(100e6);
  expect(largest).toBeGreaterThan(80e6);
  expect(db.prepare('SELECT SUM(size) - (SELECT SUM(bytes) FROM log_size) FROM log').pluck().get()).toBe(0);
  // A month later nothing is left, and the file is small again.
  for (let i = 0; i < 10000 && db.prepare('SELECT COUNT(*) AS count FROM log').get().count; i += 1) pruneLines(db, START + 31 * DAY);
  for (let i = 0; i < 1000; i += 1) pruneLines(db, START + 31 * DAY);
  db.pragma('wal_checkpoint(TRUNCATE)');
  expect(size()).toBeLessThan(5e6);
  db.close();
  fs.rmSync(folder, { recursive: true });
}, 60000);
