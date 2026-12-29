const { getLogDb, lineKey, pruneLines, saveLines } = require('./logDb');

const FLUSH_MS = 1000;
/** Of each level, in each worker. More than that says nothing new, and must not cost time. */
const MAX_PER_MINUTE = 600;
/** Different lines kept in memory while the file can't be written. Warnings and errors may use what others may not. */
const MAX_UNSAVED = 2000;
const MAX_UNSAVED_ROUTINE = 1000;
const WARN = 2;
/** The file is often locked for a moment by another worker. */
const FAILURES_TO_REPORT = 5;
/** Nothing comes after the last batch, so it may wait longer for the file. */
const LAST_WAIT_MS = 1000;

/**
 * Collects lines in memory and saves them about once a second.
 * @param {object} options
 * @param {(message: string, details: object) => void} options.warn Logs something about the log itself
 */
function createRecorder({ warn, getDb = getLogDb, now = Date.now }) {
  /** @type {Map<string, object>} */
  const unsaved = new Map();
  let minute = 0;
  let counts = [0, 0, 0, 0];
  let skipped = 0;
  let reportSkippedAt = 0;
  let failures = 0;
  let timer;

  /** Ask before a line is formatted. */
  function accepts(level) {
    const current = Math.floor(now() / 60000);
    if (current !== minute) {
      minute = current;
      counts = [0, 0, 0, 0];
    }
    counts[level] += 1;
    if (counts[level] <= MAX_PER_MINUTE) return true;
    skip();
    return false;
  }

  function add({ time, ...line }) {
    const entry = { ...line, firstAt: time, lastAt: time, count: 1 };
    const key = lineKey(entry);
    const same = unsaved.get(key);
    if (same) {
      same.count += 1;
      same.lastAt = time;
    } else if (unsaved.size < (line.level >= WARN ? MAX_UNSAVED : MAX_UNSAVED_ROUTINE)) unsaved.set(key, entry);
    else skip();
  }

  function skip() {
    if (!skipped) reportSkippedAt = now() + 60000;
    skipped += 1;
  }

  /** What can't be saved stays in memory for the next try. */
  function flush() {
    if (!unsaved.size) return;
    try {
      saveLines(getDb(), [...unsaved.values()]);
      unsaved.clear();
      failures = 0;
    } catch (error) {
      failures += 1;
      // Once, or it would log its own errors forever.
      if (failures === FAILURES_TO_REPORT) warn('Log lines can’t be saved, they are only in the output of the server', { error });
    }
  }

  function reportSkipped() {
    if (!skipped) return;
    warn('Log lines were skipped, too many at once', { lines: skipped });
    skipped = 0;
  }

  function tick() {
    if (now() >= reportSkippedAt) reportSkipped();
    flush();
    try {
      pruneLines(getDb(), now());
    } catch {
      // Tried again soon. If the file can't be written at all, saving says so.
    }
  }

  function start() {
    timer ??= setInterval(tick, FLUSH_MS);
    timer.unref();
  }

  /** For when the process ends. */
  function finish() {
    try {
      getDb().pragma(`busy_timeout = ${LAST_WAIT_MS}`);
    } catch {
      // Then `flush` can't save either.
    }
    reportSkipped();
    flush();
  }

  return { accepts, add, tick, start, finish };
}

module.exports = { createRecorder };
