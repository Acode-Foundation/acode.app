// Starts the monthly earnings run on a test database and hangs at one developer, so the test can kill it there.
const loadWithDb = require('./loadWithDb.cjs');

const [, , file, hangAt] = process.argv;
const { load } = loadWithDb(file, {
  'lib/downloadGr.js': async () => [],
  'lib/sendEmail.js': async () => {},
  'lib/calcEarnings.js': {
    indexReport: () => new Map(),
    total: async (_year, _month, user) => {
      if (user.id === Number(hangAt)) {
        process.send('hanging');
        await new Promise(() => setInterval(() => {}, 1000));
      }
      return 100;
    },
  },
});
load('lib/updateEarnings.js')(2026, 9);
