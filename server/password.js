const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scryptNow = promisify(crypto.scrypt);

/** Hashes at the same time, because they share four threads with all file reads, images and DNS lookups. */
const MAX_HASHING = 2;
/** The last one waits a few seconds. More are refused, so that a flood of sign-ins doesn't keep everyone waiting. */
const MAX_WAITING = 50;
const waiting = [];
let hashing = 0;

const COST = { N: 16_384, r: 8, p: 5 };
const KEY_LENGTH = 32;
const FORMAT = `scrypt$${COST.N}$${COST.r}$${COST.p}$`;

/** Saved for accounts without a password. No password matches it. */
const NO_PASSWORD = 'none';

/** Too many passwords are waiting to be hashed. `errorHandler` answers it with 503. */
class BusyError extends Error {
  constructor() {
    super('The server is busy. Please try again in a moment.');
  }
}

/** @returns {boolean} whether the next hash would be refused, to ask before something that can't be repeated */
function isBusy() {
  return waiting.length >= MAX_WAITING;
}

/** Like `crypto.scrypt`, but the others wait while enough are running. */
async function scrypt(...args) {
  if (isBusy()) throw new BusyError();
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
 * A wrong password takes as long as a hash, whatever is saved. Otherwise the time would tell which emails have an account.
 * @param {string} password
 * @param {string} [saved] nothing if there is no account
 * @returns {Promise<boolean>}
 */
async function comparePassword(password, saved = NO_PASSWORD) {
  if (typeof password !== 'string') return false;
  if (isOldHash(saved) && crypto.timingSafeEqual(oldHash(password), Buffer.from(saved, 'hex'))) return true;

  const [method, N, r, p, salt, hash = ''] = String(saved).split('$');
  const expected = Buffer.from(hash, 'base64url');
  // A damaged hash can be empty, which would match every password.
  if (method !== 'scrypt' || expected.length !== KEY_LENGTH) {
    await hashPassword(password);
    return false;
  }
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
  BusyError,
  NO_PASSWORD,
  isBusy,
  hashPassword,
  hashPasswordSync,
  comparePassword,
  isOutdated,
  isValidPassword,
};
