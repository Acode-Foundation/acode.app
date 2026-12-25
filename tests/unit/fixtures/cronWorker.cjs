// A stand-in for one cluster worker: tries to run each scheduled time it is told to, on the shared test database.
const loadWithDb = require('./loadWithDb.cjs');

const { db, load } = loadWithDb(process.argv[2]);
const { runOnce } = load('crons/schedule.js');

process.on('message', async ({ startAt, slots, crash }) => {
  // All workers wait for the same moment, as they do for a real cron time.
  while (Date.now() < startAt);
  let ran = 0;
  for (const slot of slots) {
    const task = async () => {
      db.prepare('INSERT INTO ran (slot, pid) VALUES (?, ?)').run(slot, process.pid);
      if (crash) process.exit(1);
    };
    if (await runOnce('test-job', new Date(slot), task)) ran++;
  }
  process.send({ ran });
});
process.send('ready');
