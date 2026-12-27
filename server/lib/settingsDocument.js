/**
 * The synced document: `{ settings: {...}, keyBindings: {...} }`. Its keys belong to the app and its plugins and are not
 * known here, so that a new setting is synced without a change on the server. Only its shape and size are checked.
 */
const SECTIONS = ['settings', 'keyBindings'];
const LIMITS = {
  /** Per section. */
  keys: 1000,
  keyLength: 128,
  depth: 12,
  /** Of the whole document as JSON. The defaults take 26 KB. */
  bytes: 256 * 1024,
  /** Of the whole document as it is stored. Real settings take below 1 KB, while files hardly get smaller. */
  storedBytes: 32 * 1024,
};
/** JSON.parse keeps it as a normal key, but assigning it replaces the prototype. */
const FORBIDDEN_KEY = '__proto__';

class SettingsError extends Error {
  /**
   * @param {number} status
   * @param {string} message without names or values of settings, because reasons are kept in the failure log
   * @param {string} [key] the setting that caused it, as `section.key`
   */
  constructor(status, message, key) {
    super(message);
    this.status = status;
    this.key = key;
  }
}

class NotProError extends SettingsError {
  constructor() {
    super(403, 'Settings sync needs Acode Pro on your account.');
  }
}

/**
 * Throws a `SettingsError` if the changes can't be applied. Settings that aren't mentioned always stay.
 * @param {object | null} document
 * @param {Record<string, { set?: object, remove?: string[] }>} changes by section
 * @returns {object} a new document
 */
function applyChanges(document, changes) {
  if (!isObject(changes)) throw new SettingsError(400, 'Changes must be an object.');
  const unknown = Object.keys(changes).find((section) => !SECTIONS.includes(section));
  if (unknown !== undefined) throw new SettingsError(400, 'Unknown section.');

  const result = {};
  for (const section of SECTIONS) {
    const values = new Map(Object.entries(document?.[section] ?? {}));
    if (Object.hasOwn(changes, section)) applySection(section, values, changes[section]);
    if (values.size > LIMITS.keys) {
      // The last one is always new, because only new settings are added at the end.
      const key = `${section}.${[...values.keys()].at(-1)}`;
      throw new SettingsError(413, `Only ${LIMITS.keys} entries can be synced per section.`, key);
    }
    result[section] = Object.fromEntries(values);
  }
  return result;
}

function applySection(section, values, change) {
  if (!isObject(change) || Object.keys(change).some((name) => name !== 'set' && name !== 'remove')) {
    throw new SettingsError(400, 'A section can only have "set" and "remove".');
  }
  const { set = {}, remove = [] } = change;
  if (!isObject(set) || !Array.isArray(remove)) throw new SettingsError(400, '"set" must be an object and "remove" a list.');

  for (const key of remove) {
    checkKey(section, key);
    if (Object.hasOwn(set, key)) throw new SettingsError(400, "A setting can't be set and removed at once.", `${section}.${key}`);
    values.delete(key);
  }
  for (const [key, value] of Object.entries(set)) {
    checkKey(section, key);
    checkValue(value, `${section}.${key}`);
    values.set(key, value);
  }
}

function checkKey(section, key) {
  if (typeof key !== 'string') throw new SettingsError(400, 'Names of settings must be text.');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the ones to refuse
  if (!key || key.length > LIMITS.keyLength || key === FORBIDDEN_KEY || /[\u0000-\u001f\u007f]/.test(key)) {
    // The whole name, however long, so that the app finds the setting it has to leave out.
    throw new SettingsError(400, 'Invalid name of a setting.', `${section}.${key}`);
  }
}

function checkValue(value, key, depth = 1) {
  // JSON.parse reads 1e999 as Infinity, which would be saved as null.
  if (typeof value === 'number' && !Number.isFinite(value)) throw new SettingsError(400, 'Invalid number.', key);
  if (value === null || typeof value !== 'object') return;
  if (depth >= LIMITS.depth) throw new SettingsError(400, 'This setting is nested too deeply.', key);
  if (Object.hasOwn(value, FORBIDDEN_KEY)) throw new SettingsError(400, 'This setting contains an invalid name.', key);
  for (const child of Object.values(value)) checkValue(child, key, depth + 1);
}

/**
 * @param {string} json the whole document
 * @param {object} changes that led to it, already applied
 */
function checkSize(json, changes) {
  if (Buffer.byteLength(json) > LIMITS.bytes) throw tooLarge(changes);
}

/** For content that is small enough as JSON, but not once it is compressed. */
function checkStoredSize(content, changes) {
  if (content.length > LIMITS.storedBytes) throw tooLarge(changes);
}

/**
 * Names the largest setting that was sent, which is most likely the one to leave out. Never one that is only stored:
 * the app can't leave that out, so it would send the same changes again.
 */
function tooLarge(changes) {
  let largest = { size: -1 };
  for (const section of SECTIONS) {
    for (const [key, value] of Object.entries(changes[section]?.set ?? {})) {
      const size = JSON.stringify(value).length;
      if (size > largest.size) largest = { size, key: `${section}.${key}` };
    }
  }
  return new SettingsError(413, 'These settings are too large to sync.', largest.key);
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

module.exports = { applyChanges, checkSize, checkStoredSize, SettingsError, NotProError, LIMITS, SECTIONS };
