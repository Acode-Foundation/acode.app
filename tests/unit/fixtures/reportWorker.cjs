// Downloads a report from a storage server on this machine: STORAGE_EMULATOR_HOST=<url> node reportWorker.cjs [time limit in ms] [how long to stay after it]
const timers = require('node:timers/promises');

// The waits between attempts, much shorter.
const wait = timers.setTimeout;
timers.setTimeout = (ms, ...args) => wait(ms / 20, ...args);
const downloadReport = require('../../../server/lib/downloadGr');

const [limit, stay] = process.argv.slice(2);
if (limit) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = () => timeout(Number(limit));
}

const warnings = [];
process.on('warning', ({ name, message }) => warnings.push(`${name}: ${message}`));

(async () => {
  const result = await downloadReport(2026, 12, 'sales').then(
    (rows) => ({ rows, missing: rows.missing }),
    ({ code, message }) => ({ error: code ?? message }),
  );
  // Warnings are sent in a later tick, and an answer can come after the limit.
  await new Promise((resolve) => (stay ? setTimeout(resolve, Number(stay)) : setImmediate(resolve)));
  process.stdout.write(JSON.stringify({ ...result, warnings }), () => process.exit());
})();
