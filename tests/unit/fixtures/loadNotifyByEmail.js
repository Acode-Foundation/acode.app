import fs from 'node:fs';
import vm from 'node:vm';
import log from '../../../server/lib/log';

const source = fs.readFileSync(new URL('../../../server/lib/notifyByEmail.js', import.meta.url), 'utf8');

/** The real `server/lib/notifyByEmail.js`, which sends with the given function. */
export default function loadNotifyByEmail(sendEmail) {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, require: (name) => (name === './log' ? log : sendEmail) });
  return module.exports;
}
