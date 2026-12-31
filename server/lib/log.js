const path = require('node:path');
const { formatWithOptions } = require('node:util');
const { note } = require('./failedRequests');
const redact = require('./redact');

/**
 * The log of the server. Use it instead of `console`, with one area per file:
 *
 *   const log = require('./log')('store');
 *   log.info('Purchase acknowledged', { product });
 *   log.error('Purchase not saved', { error, order: row.id });
 *
 * `error` is for what is broken and needs someone, `warn` for what is unusual but handled, `info` for important events and
 * `debug`, which is only shown in development, for the rest. The message is a fixed text that says what happened, and the details
 * are values, never whole objects. `error` can be an Error or the reason as a text.
 *
 * Everything is printed, for pm2. Only the server also saves it for the admin Logs tab (`start`), never a script or a test.
 */

const LEVELS = ['debug', 'info', 'warn', 'error'];
const [DEBUG, INFO, WARN, ERROR] = LEVELS.keys();
const METHODS = ['log', 'log', 'warn', 'error'];
const LOWEST = process.env.NODE_ENV === 'development' ? DEBUG : INFO;
const MAX_MESSAGE = 500;
const MAX_VALUE = 500;
const MAX_DETAILS = 1000;
const MAX_FRAMES = 12;
const ROOT = `${path.resolve(__dirname, '../..')}${path.sep}`;
/** Of packages: enough to recognize an object, but not all of it. */
const INSPECT = { depth: 1, breakLength: Number.POSITIVE_INFINITY, maxArrayLength: 5, maxStringLength: 200 };

const areas = new Set(['console']);
/** Errors that were logged where they happened. When a caller logs one again, to say what it was for, its place isn't repeated. */
const located = new WeakSet();
/** What prints, also while `console` itself comes here. */
let output = console;
let recorder;

/** @param {string} area At most 8 letters, so that the columns stay aligned */
function createLog(area) {
  areas.add(area);
  return {
    debug: (message, details) => write(DEBUG, area, message, details),
    info: (message, details) => write(INFO, area, message, details),
    warn: (message, details) => write(WARN, area, message, details),
    error: (message, details) => write(ERROR, area, message, details),
  };
}

function write(level, area, message, details) {
  if (level < LOWEST) return;
  try {
    // Also if it is one too many for the log.
    if (level === ERROR) note(details?.error instanceof Error ? details.error : `${message} ${describe(details)}`);
    if (recorder && !recorder.accepts(level)) return;
    record(level, area, message, details);
  } catch {
    // Logging must never break what it is about.
  }
}

function record(level, area, message, details, print = true) {
  const line = {
    time: Date.now(),
    level,
    area,
    message: redact(message, MAX_MESSAGE),
    details: describe(details).slice(0, MAX_DETAILS),
    stack: level === ERROR ? readStack(details?.error) : '',
  };
  if (print) output[METHODS[level]](format(line));
  recorder?.add(line);
}

/** `2026-12-29 21:03:28 INFO  store    Purchase acknowledged  product=plugin_123`, in UTC. */
function format({ time, level, area, message, details, stack }) {
  const date = new Date(time).toISOString().slice(0, 19).replace('T', ' ');
  const text = `${date} ${LEVELS[level].toUpperCase().padEnd(5)} ${area.padEnd(8)} ${message}${details && `  ${details}`}`;
  return stack ? `${text}\n${stack.replace(/^/gm, '    ')}` : text;
}

function describe(details) {
  if (!details) return '';
  return Object.entries(details)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name, value]) => describeDetail(name, value))
    .join(' ');
}

/** Redacted before it is quoted, because the quotes in it would look different after that. */
function describeDetail(name, value) {
  let text;
  if (value instanceof Error) text = describeError(value);
  else if (typeof value === 'object') text = formatWithOptions(INSPECT, value);
  else text = String(value);
  // With its name, because that can tell that the value is a secret.
  text = redact(`${name}=${text}`, MAX_VALUE).slice(name.length + 1);
  return `${name}=${/[\s"=]/.test(text) ? JSON.stringify(text) : text}`;
}

/** With its code and cause, because `fetch failed` alone says nothing. */
function describeError(error) {
  try {
    const { name, message, code, cause } = error;
    const more = [code, cause instanceof Error && (cause.message || cause.code)].filter((text) => text && !String(message).includes(text));
    return `${name}: ${message}${more.length ? ` (${more.join(', ')})` : ''}`;
  } catch {
    // Of a package that has something else than texts in it, such as a Symbol.
    return 'Error that can’t be described';
  }
}

/** Where it happened, one place per line. The message is in the details already. */
function readStack(error) {
  let stack;
  let message;
  try {
    stack = error?.stack;
    message = String(error?.message);
  } catch {}
  if (typeof stack !== 'string' || located.has(error)) return '';
  located.add(error);
  // Without the message, because it can contain lines that look like places.
  const start = stack.indexOf(message);
  return stack
    .slice(start < 0 ? 0 : start + message.length)
    .slice(0, 10000)
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, MAX_FRAMES)
    .map((line) => redact(line.replaceAll(ROOT, ''), 200))
    .join('\n');
}

/** Saves everything from now on, also what packages print, why the process crashed and when it stops. Only for the server. */
function start(options) {
  if (recorder) return;
  const { createRecorder } = require('./logRecorder');
  recorder = createRecorder({ warn: (message, details) => record(WARN, 'log', message, details), ...options });
  recorder.start();
  watchConsole();
  // Node prints the crash itself.
  process.on('uncaughtExceptionMonitor', (error) => {
    record(ERROR, 'server', 'Worker crashed', { error }, false);
    recorder.finish();
  });
  // pm2 has a listener, prints them and lets the worker go on. Without one, Node ends the process, which must stay so.
  if (process.listenerCount('unhandledRejection')) {
    process.on('unhandledRejection', (error) => record(ERROR, 'server', 'Promise not handled', { error }, false));
  }
  process.on('exit', () => recorder.finish());
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      record(INFO, 'server', 'Worker stopped', { pid: process.pid, signal });
      recorder.finish();
      // Ends the process as it would without this, unless someone else takes care of the signal.
      if (!process.listenerCount(signal)) process.kill(process.pid, signal);
    });
  }
}

function watchConsole() {
  output = { ...console };
  const levels = { debug: DEBUG, trace: DEBUG, log: INFO, info: INFO, warn: WARN, error: ERROR };
  for (const [method, level] of Object.entries(levels)) {
    console[method] = (...values) => {
      if (level < LOWEST) return;
      const error = values.find((value) => value instanceof Error);
      const text = formatValues(values, error).slice(0, 2 * MAX_MESSAGE);
      // An empty line, which only separates others.
      if (!text.trim() && !error) return;
      write(isNodeWarning(values[0]) ? WARN : level, 'console', text || 'Error', { error });
    };
  }
}

/** Without the Error, which is in the details, unless a placeholder such as `%s` is for it: the other values would move up. */
function formatValues(values, error) {
  const places = typeof values[0] === 'string' ? (values[0].match(/%[sdifjoOc]/g)?.length ?? 0) : 0;
  const index = values.indexOf(error);
  let texts = values;
  if (error && index > 0 && index <= places) texts = values.with(index, describeError(error));
  else if (error) texts = values.filter((value) => value !== error);
  return formatWithOptions(INSPECT, ...texts);
}

/** Node prints its own warnings, such as of a deprecated function, with `console.error`: `(node:123) DeprecationWarning: …`. */
function isNodeWarning(text) {
  return typeof text === 'string' && text.startsWith(`(${process.release.name}:${process.pid}) `);
}

module.exports = Object.assign(createLog, { LEVELS, start, areas: () => [...areas].sort() });
