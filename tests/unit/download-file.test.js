// @vitest-environment jsdom
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';

// Only this function, because the module needs the whole client.
const source = fs.readFileSync('client/lib/helpers.js', 'utf8').match(/export (async function downloadFile[\s\S]*?\n})/)[1];
const click = vi.fn();
const downloadFile = vm.runInNewContext(`(${source})`, {
  fetch: async () => new Response('zip', { headers: { 'Content-Disposition': 'attachment; filename="a.zip"' } }),
  crypto: crypto.webcrypto,
  Uint8Array,
  Error,
  URL: { createObjectURL: () => 'blob:zip', revokeObjectURL() {} },
  document: { createElement: () => ({ click }) },
  setTimeout() {},
});

it('saves a file only if it has the expected hash', async () => {
  await downloadFile('/zip', crypto.createHash('sha256').update('zip').digest('hex'));
  await downloadFile('/zip');
  expect(click).toHaveBeenCalledTimes(2);
  await expect(downloadFile('/zip', 'a'.repeat(64))).rejects.toThrow('Reload the page');
  expect(click).toHaveBeenCalledTimes(2);
});
