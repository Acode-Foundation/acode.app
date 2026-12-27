const UserSettings = require('../entities/userSettings');
const UserSettingsHistory = require('../entities/userSettingsHistory');
const { decode, encode } = require('./settingsCodec');
const { applyChanges, checkSize, checkStoredSize } = require('./settingsDocument');

/**
 * @typedef {object} SyncedSettings
 * @property {number} revision 0 if nothing was ever stored
 * @property {object | null} data null if nothing is stored now
 */

/** @returns {SyncedSettings} */
function read(userId) {
  return expand(UserSettings.find(userId));
}

/**
 * Applies the changes a device made to the revision it knows. If that isn't the current one, nothing is saved and the
 * current settings are returned, so that the device can ask which ones to keep.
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

  checkSize(json, changes);
  const encoded = encode(json);
  checkStoredSize(encoded.content, changes);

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
  if (!stored) return { revision: 0, data: null };
  return { revision: stored.revision, data: stored.content && JSON.parse(decode(stored)) };
}

module.exports = { read, write, listVersions, readVersion };
