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

  const history = new Map();
  for (const transfer of transfers) {
    const key = String(transfer.plugin_id);
    if (!history.has(key)) history.set(key, []);
    history.get(key).push(transfer);
  }

  // A plugin that never changed hands while involving this developer was theirs all along.
  const whole = currentIds.filter((id) => !history.has(String(id)));
  const partial = [];
  for (const list of history.values()) {
    const pluginId = list[0].plugin_id;
    const add = (from, to) => {
      const clippedFrom = from === null || from < start ? start : from;
      const clippedTo = to === null || to > end ? end : to;
      if (clippedFrom >= clippedTo) return;
      if (clippedFrom === start && clippedTo === end) whole.push(pluginId);
      else partial.push({ pluginId, from: clippedFrom, to: clippedTo });
    };

    let owner = list[0].from_user_id;
    let since = null;
    for (const transfer of list) {
      if (Number(owner) === Number(userId)) add(since, transfer.created_at);
      owner = transfer.to_user_id;
      since = transfer.created_at;
    }
    if (Number(owner) === Number(userId)) add(since, null);
  }

  return { whole, partial };
}

module.exports = { periods };
