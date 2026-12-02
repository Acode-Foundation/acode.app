const db = require('./db');
// Creates the plugin_transfer table in processes that load no other entity, such as the crons.
require('../entities/pluginTransfer');

/**
 * @typedef {object} OwnedPeriods
 * @property {Array<string|number>} whole plugins the developer owned for the whole range
 * @property {Array<{pluginId: string|number, from: string, to: string}>} partial plugins owned for part of it, from inclusive, to exclusive
 */

/**
 * When a developer owned their plugins during a range. Earnings follow the owner at the time of each sale or
 * download, so a transfer never moves earnings from before it to the new owner, or later ones to the old owner.
 * @param {number} userId
 * @param {Array<string|number>} currentIds plugins the developer owns now
 * @param {string} start range start, inclusive
 * @param {string} end range end, exclusive
 * @returns {OwnedPeriods}
 */
function periods(userId, currentIds, start, end) {
  const transfers = db
    .prepare(
      `SELECT plugin_id, from_user_id, to_user_id, created_at FROM plugin_transfer
       WHERE plugin_id IN (SELECT plugin_id FROM plugin_transfer WHERE from_user_id = ? OR to_user_id = ?)
       ORDER BY plugin_id, created_at, id`,
    )
    .all(userId, userId);
  // Most developers never transferred anything: all their plugins are theirs for the whole range.
  if (!transfers.length) return { whole: [...currentIds], partial: [] };

  const history = new Map();
  for (const transfer of transfers) {
    const key = String(transfer.plugin_id);
    if (!history.has(key)) history.set(key, []);
    history.get(key).push(transfer);
  }

  // A hard-deleted plugin's id can be published again by anyone. Transfers from before the plugin now under
  // that id was created belong to the deleted one, so they never give anyone a share of the new plugin.
  const createdAt = new Map(
    db
      .prepare('SELECT id, created_at FROM plugin WHERE id IN (SELECT plugin_id FROM plugin_transfer WHERE from_user_id = ? OR to_user_id = ?)')
      .all(userId, userId)
      .map((row) => [String(row.id), row.created_at]),
  );
  const current = new Set(currentIds.map(String));

  // A plugin that never changed hands while involving this developer was theirs all along.
  const whole = currentIds.filter((id) => !history.has(String(id)));
  const partial = [];
  for (const [key, list] of history) {
    const pluginId = list[0].plugin_id;
    const add = (from, to) => {
      const clippedFrom = from === null || from < start ? start : from;
      const clippedTo = to === null || to > end ? end : to;
      if (clippedFrom >= clippedTo) return;
      if (clippedFrom === start && clippedTo === end) whole.push(pluginId);
      else partial.push({ pluginId, from: clippedFrom, to: clippedTo });
    };
    // Adds this developer's windows from a run of transfers. The last owner keeps it until `until` (null: still).
    const walk = (run, since, until) => {
      let owner = run[0].from_user_id;
      for (const transfer of run) {
        if (Number(owner) === Number(userId)) add(since, transfer.created_at);
        owner = transfer.to_user_id;
        since = transfer.created_at;
      }
      if (Number(owner) === Number(userId)) add(since, until);
    };

    const bornAt = createdAt.get(key) ?? null;
    const before = bornAt === null ? list : list.filter((transfer) => transfer.created_at < bornAt);
    const after = bornAt === null ? [] : list.filter((transfer) => transfer.created_at >= bornAt);
    if (before.length) walk(before, null, bornAt);
    if (after.length) walk(after, bornAt, null);
    else if (bornAt !== null && current.has(key)) add(bornAt, null);
  }

  return { whole, partial };
}

/**
 * Who owned a plugin at a moment, following its transfers. A transfer belongs to the new owner from the second it happened.
 * @param {string|number} pluginId
 * @param {string} at timestamp, 'YYYY-MM-DD HH:mm:ss'
 * @param {{user_id: number, created_at: string}} plugin the plugin's current row
 * @returns {number|null} the owner's user id, or null for a moment before the plugin now under this id existed
 */
function ownerAt(pluginId, at, plugin) {
  // Only transfers of the plugin now under this id; an earlier, hard-deleted one may have used it.
  const since = plugin.created_at ?? '';
  if (at < since) return null;
  const last = db
    .prepare(
      'SELECT to_user_id FROM plugin_transfer WHERE plugin_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1',
    )
    .get(String(pluginId), since, at);
  if (last) return last.to_user_id;
  const next = db
    .prepare('SELECT from_user_id FROM plugin_transfer WHERE plugin_id = ? AND created_at >= ? AND created_at > ? ORDER BY created_at, id LIMIT 1')
    .get(String(pluginId), since, at);
  return next ? next.from_user_id : plugin.user_id;
}

module.exports = { periods, ownerAt };
