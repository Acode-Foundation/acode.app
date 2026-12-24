// These are marketplace account IDs, independent of the name/email in plugin.json.
const publishers = new Map(
  [
    ['acode.ai.agent', process.env.ACODE_PREINSTALL_AI_PUBLISHER],
    ['io.foxbiz.acode_academy', process.env.ACODE_PREINSTALL_ACADEMY_PUBLISHER],
  ].filter(([, publisher]) => /^[1-9]\d*$/.test(publisher)),
);

// Prepare lazily, after application startup. A server without provisioned storage
// must still serve normal listings and must never acknowledge an unsaved receipt.
let store;
function storage() {
  if (!publishers.size) return null;
  if (store !== undefined) return store;
  const db = require('./db');
  try {
    const insert = db.prepare(`INSERT INTO plugin_preinstall_receipt (plugin_id, receipt) VALUES (?, ?)
      ON CONFLICT(plugin_id, receipt) DO NOTHING`);
    const increment = db.prepare(`INSERT INTO plugin_preinstall_total (plugin_id, total) VALUES (?, 1)
      ON CONFLICT(plugin_id) DO UPDATE SET total = total + 1`);
    const totals = db.prepare('SELECT plugin_id, total FROM plugin_preinstall_total');
    const plugin = db.prepare(`SELECT id, user_id, price, status, version, supported_editor, min_version_code
      FROM plugin WHERE id = ?`);
    // Only a scan of the published upload may pin its bytes. A held update,
    // an admin rescan, or a release from a previous owner cannot authorize it.
    const scan = db.prepare(`SELECT zip_sha256 FROM plugin_scan
      WHERE plugin_id = ? AND user_id = ? AND version = ?
        AND kind IN ('publish', 'update') AND status IN ('recorded', 'applied', 'approved')
      ORDER BY id DESC LIMIT 1`);
    function approved(id) {
      if (!publishers.has(id)) return;
      const row = plugin.get(id);
      if (row?.status === 1 && (row.price ?? 0) === 0 && String(row.user_id) === publishers.get(id)) return row;
    }
    const save = db.transaction((id, receipt) => {
      if (!approved(id)) return false;
      if (insert.run(id, receipt).changes) increment.run(id);
      return true;
    });
    store = { approved, scan, save, totals };
  } catch (error) {
    console.error('Plugin preinstall storage unavailable:', error.message);
    store = null;
  }
  return store;
}

function manifest() {
  const db = storage();
  if (!db) return null;
  const plugins = [];
  for (const [id, publisher] of publishers) {
    const row = db.approved(id);
    if (!row || !Number.isSafeInteger(row.min_version_code) || row.min_version_code < 0) continue;
    const sha256 = db.scan.get(id, row.user_id, row.version)?.zip_sha256;
    if (!/^[a-f0-9]{64}$/.test(sha256)) continue;
    plugins.push({ id, publisher, version: row.version, sha256, minVersionCode: row.min_version_code, supportedEditor: row.supported_editor });
  }
  return plugins;
}

function record(id, receipt) {
  const db = storage();
  if (!db) return null;
  return publishers.has(id) && db.save.immediate(id, receipt);
}

// Merge the two public counters only after sorting and pagination. The ranking,
// verification and payout queries continue to use the ordinary download data.
function publicTotals(rows) {
  if (!publishers.size || !rows.some((row) => publishers.has(row?.id))) return rows;
  const db = storage();
  if (!db) return rows;
  let totals;
  try {
    totals = new Map(db.totals.all().map(({ plugin_id, total }) => [plugin_id, total]));
  } catch (error) {
    console.error('Failed to load plugin preinstall totals:', error.message);
    return rows;
  }
  return rows.map((row) => {
    if (!publishers.has(row.id) || !totals.has(row.id)) return row;
    const downloads = Number(row.downloads ?? 0) + totals.get(row.id);
    return { ...row, downloads: typeof row.downloads === 'string' ? String(downloads) : downloads };
  });
}

module.exports = { manifest, record, publicTotals };
