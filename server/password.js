const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptNow = promisify(crypto.scrypt);

/** Hashes at the same time, because they share four threads with all file reads, images and DNS lookups. */
const MAX_HASHING = 2;
const waiting = [];
let hashing = 0;

const COST = { N: 16_384, r: 8, p: 5 };
const KEY_LENGTH = 32;
const FORMAT = `scrypt$${COST.N}$${COST.r}$${COST.p}$`;

/** Saved for accounts without a password. No password matches it. */
const NO_PASSWORD = 'none';

/** Like `crypto.scrypt`, but the others wait while enough are running. */
async function scrypt(...args) {
  if (hashing >= MAX_HASHING) await new Promise((resolve) => waiting.push(resolve));
  else hashing++;
  try {
    return await scryptNow(...args);
  } finally {
    // The next one takes this place.
    if (waiting.length) waiting.shift()();
    else hashing--;
  }
}

/**
 * @param {string} password
 * @returns {Promise<string>} what is saved: the method, its cost, a random salt and the hash
 */
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return toSaved(salt, await scrypt(password, salt, KEY_LENGTH, COST));
}

/** Blocks the server for as long as the hash takes, so only for its start. */
function hashPasswordSync(password) {
  const salt = crypto.randomBytes(16);
  return toSaved(salt, crypto.scryptSync(password, salt, KEY_LENGTH, COST));
}

function toSaved(salt, hash) {
  return `${FORMAT}${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

/**
 * @param {string} password
 * @param {string} saved
 * @returns {Promise<boolean>}
 */
async function comparePassword(password, saved) {
  if (typeof password !== 'string' || typeof saved !== 'string') return false;
  if (isOldHash(saved)) return crypto.timingSafeEqual(oldHash(password), Buffer.from(saved, 'hex'));

  const [method, N, r, p, salt, hash] = saved.split('$');
  if (method !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  // A damaged hash can be empty, which would match every password.
  if (expected.length !== KEY_LENGTH) return false;
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, expected);
}

/**
 * @param {string} saved
 * @returns {boolean} whether it should be saved again in the way it is done now
 */
function isOutdated(saved) {
  return !saved.startsWith(FORMAT);
}

/** Passwords were saved as SHA-256 until December 2026. They are replaced when their owner signs in. */
function isOldHash(saved) {
  return /^[a-f0-9]{64}$/.test(saved);
}

function oldHash(password) {
  return crypto.createHash('sha256').update(password).digest();
}

function isValidPassword(password) {
  return typeof password === 'string' && password.trim().length >= 6;
}

module.exports = {
  NO_PASSWORD,
  hashPassword,
  hashPasswordSync,
  comparePassword,
  isOutdated,
  isValidPassword,
};
