// Adds to a number in a file, reading and writing it in separate steps. Without a lock, processes lose each other's additions.
const fs = require('node:fs');
const path = require('node:path');

const [root, file, times] = process.argv.slice(2);
const { createProcessLock } = require(path.join(root, 'server/lib/processLock'));
const withLock = createProcessLock('test');

Promise.all(
  Array.from({ length: Number(times) }, () =>
    withLock('counter', async () => {
      const value = Number(await fs.promises.readFile(file, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 1));
      await fs.promises.writeFile(file, String(value + 1));
    }),
  ),
).then(() => process.exit(0));
