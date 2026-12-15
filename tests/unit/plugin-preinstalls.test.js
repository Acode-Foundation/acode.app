import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../server/lib/pluginPreinstalls.js', import.meta.url), 'utf8');
const ai = 'acode.ai.agent';
const academy = 'io.foxbiz.acode_academy';
const env = { ACODE_PREINSTALL_AI_PUBLISHER: '42', ACODE_PREINSTALL_ACADEMY_PUBLISHER: '17' };
const receipt = 'af'.repeat(16);
const sha256 = 'bc'.repeat(32);

// Isolate the actual service. No database file, SQLite instance or server.
function load(config = env) {
  const plugin = vi.fn(() => ({ status: 1, user_id: 42, version: '2.0.0', price: 0, min_version_code: 1002, supported_editor: 'cm' }));
  const scan = vi.fn(() => ({ zip_sha256: sha256 }));
  const insert = vi.fn(() => ({ changes: 1 }));
  const increment = vi.fn();
  const totals = vi.fn(() => [{ plugin_id: ai, total: 120 }]);
  const db = {
    transaction: (fn) => ({ immediate: fn }),
    prepare: vi.fn((sql) => {
      if (sql.startsWith('INSERT INTO plugin_preinstall_receipt')) return { run: insert };
      if (sql.startsWith('INSERT INTO plugin_preinstall_total')) return { run: increment };
      if (sql.includes('FROM plugin_preinstall_total')) return { all: totals };
      if (sql.includes('FROM plugin_scan')) return { get: scan };
      if (sql.includes('FROM plugin WHERE')) return { get: plugin };
      throw new Error('Unexpected storage access');
    }),
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    process: { env: config },
    console: { error: vi.fn() },
    require(name) {
      if (name !== './db') throw new Error(`Unexpected import: ${name}`);
      return db;
    },
  });
  return { ...module.exports, db, plugin, scan, insert, increment, totals };
}

it('preinstall manifest pins a scanned release to the trusted current publisher', () => {
  const service = load();
  expect(service.manifest()).toEqual([{ id: ai, publisher: '42', version: '2.0.0', sha256, minVersionCode: 1002, supportedEditor: 'cm' }]);
  expect(service.scan).toHaveBeenCalledExactlyOnceWith(ai, 42, '2.0.0');
  for (const minimum of [-1, null, 290.5]) {
    service.plugin.mockReturnValueOnce({ user_id: 42, status: 1, price: 0, version: '2.0.0', supported_editor: 'cm', min_version_code: minimum });
    expect(service.manifest()).toEqual([]);
  }
  service.scan.mockReturnValue(undefined);
  expect(service.manifest()).toEqual([]);
  expect(service.record(ai, receipt)).toBe(true); // The bundled ZIP needs no remote scan.
  expect(service.record(academy, receipt)).toBe(false); // Wrong publisher.
  expect(service.record('other.plugin', receipt)).toBe(false);
  for (const changes of [{ status: 0 }, { status: 3 }, { price: 10 }]) {
    service.plugin.mockReturnValue({ user_id: 42, status: 1, price: 0, ...changes });
    expect(service.record(ai, receipt)).toBe(false);
    expect(service.manifest()).toEqual([]);
  }
  expect(service.insert).toHaveBeenCalledExactlyOnceWith(ai, receipt);
});

it('preinstall retries acknowledge duplicate receipts and add to public totals without changing rank order or ordinary counts', () => {
  const service = load();
  service.insert.mockReturnValueOnce({ changes: 1 }).mockReturnValueOnce({ changes: 0 });
  expect(service.record(ai, receipt)).toBe(true);
  expect(service.record(ai, receipt)).toBe(true);
  expect(service.increment).toHaveBeenCalledExactlyOnceWith(ai);
  const rows = [
    { id: 'other', downloads: '99' },
    { id: ai, downloads: '8' },
  ];
  expect(service.publicTotals(rows)).toEqual([rows[0], { id: ai, downloads: '128' }]);
  expect(rows[1].downloads).toBe('8');
  expect(service.totals).toHaveBeenCalledOnce();
});

it('preinstall endpoints stay unavailable without configuration or storage and listings stay usable', () => {
  const disabled = load({});
  const missing = load();
  missing.db.prepare.mockImplementation(() => {
    throw new Error('not provisioned');
  });
  for (const service of [disabled, missing]) {
    expect(service.manifest()).toBeNull();
    expect(service.record(ai, receipt)).toBeNull();
    const rows = [{ id: ai, downloads: '9' }];
    expect(service.publicTotals(rows)).toBe(rows);
  }
  expect(disabled.db.prepare).not.toHaveBeenCalled();
  expect(missing.db.prepare).toHaveBeenCalledOnce();
});
