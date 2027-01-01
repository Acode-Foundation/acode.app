import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStorage } from '../../server/lib/storage';

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acode-storage-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('measures the disk of a folder, and answers without one', async () => {
  const disk = await createStorage(dir).disk();
  expect(disk.total).toBeGreaterThan(0);
  expect(disk.free).toBeLessThanOrEqual(disk.total);
  expect(await createStorage(path.join(dir, 'missing')).disk()).toBeNull();
});

it('takes the free space from what is left for the server, and the used space without what only root may use', async () => {
  const statfs = vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ blocks: 1000, bfree: 300, bavail: 250, bsize: 4096 });
  expect(await createStorage(dir).disk()).toEqual({ total: 4096000, free: 1024000, used: 2867200 });
  statfs.mockResolvedValue({ blocks: 0, bfree: 0, bavail: 0, bsize: 4096 });
  expect(await createStorage(dir).disk()).toBeNull();
  statfs.mockRestore();
});
