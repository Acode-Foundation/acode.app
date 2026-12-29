import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../../server/lib/notifyByEmail.js', import.meta.url), 'utf8');

/** The real `server/lib/notifyByEmail.js`, which sends with the given function. */
export default function loadNotifyByEmail(sendEmail) {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, console, require: () => sendEmail });
  return module.exports;
}
