const UserSettings = require('../entities/userSettings');
const UserSettingsHistory = require('../entities/userSettingsHistory');
const { decode, encode } = require('./settingsCodec');
const { applyChanges, checkSize, checkStoredSize } = require('./settingsDocument');

/**
 * @typedef {object} SyncedSettings
 * @property {number} revision 0 if nothing is stored
 * @property {object | null} data
 */

/** @returns {SyncedSettings} */
function read(userId) {
  return expand(UserSettings.find(userId));
}

/**
 * Applies the changes a device made to the revision it knows. If that isn't the current one, nothing is saved and the
 * current settings are returned, for the device to merge.
 * @param {number} userId
 * @param {number} baseRevision
 * @param {object} changes see `applyChanges`
 * @returns {{ revision: number } | (SyncedSettings & { conflict: true })}
 */
function write(userId, baseRevision, changes) {
  const stored = UserSettings.find(userId);
  const current = expand(stored);
  if (current.revision !== baseRevision) return { conflict: true, ...current };

  const next = applyChanges(current.data, changes);
  const json = JSON.stringify(next);
  if (current.data && json === JSON.stringify(current.data)) return { revision: current.revision };

  checkSize(json, next);
  const encoded = encode(json);
  checkStoredSize(encoded.content, next);

  const revision = UserSettings.replace(userId, stored, encoded);
  return revision === null ? { conflict: true, ...read(userId) } : { revision };
}

/** @returns {{ revision: number, savedAt: string }[]} newest first */
function listVersions(userId) {
  return UserSettingsHistory.list(userId).map((revision) => ({ revision, savedAt: new Date(revision).toISOString() }));
}

/** @returns {SyncedSettings | null} */
function readVersion(userId, revision) {
  const version = UserSettingsHistory.find(userId, revision);
  return version ? expand(version) : null;
}

function expand(stored) {
  return stored ? { revision: stored.revision, data: JSON.parse(decode(stored)) } : { revision: 0, data: null };
}

module.exports = { read, write, listVersions, readVersion };
