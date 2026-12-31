// A worker of a server: node logWorker.cjs <copy of the server> <what to do> [name]
const path = require('node:path');

const [root, action, name] = process.argv.slice(2);
if (action === 'pm2') process.on('unhandledRejection', () => {});
const createLog = require(path.join(root, 'server/lib/log'));
const log = createLog('test');
if (action !== 'script') createLog.start();

if (action === 'many') {
  for (let i = 0; i < 200; i += 1) {
    log.error('Same everywhere');
    log.info('Only here', { worker: name, line: i });
  }
  process.exit();
} else if (action === 'crash') {
  log.info('Before the crash');
  setTimeout(() => {
    throw new Error('Out of paper for ann@example.com');
  }, 20);
} else if (action === 'reject' || action === 'pm2') Promise.reject(new Error('Nobody waits for this'));
else if (action === 'signal') {
  log.info('Before the signal');
  setInterval(() => {}, 1000);
  process.stdout.write('ready\n');
} else if (action === 'packages') {
  console.log('Hello %s', 'world', { deep: { deeper: { deepest: 1 } } });
  console.error('Not sent:', new Error('No route'));
  console.log('Port:', undefined);
  console.log();
  console.error('%s failed for %s', new Error('Upload'), 'b');
  console.error(new Error('Alone'));
  console.error('Odd: %s', Object.assign(new Error('Odd'), { code: Symbol('code') }));
  console.error('Odd:', Object.assign(new Error('Odd'), { message: Symbol('message') }));
  process.exit();
} else if (action === 'warning') {
  process.emitWarning('This is old', 'DeprecationWarning');
  // Printed in a later tick.
  setImmediate(() => process.exit());
} else log.info('Only printed');
