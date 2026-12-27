const path = require('node:path');
const { constants, zstdCompressSync, zstdDecompressSync } = require('node:zlib');

/**
 * Most users keep most defaults, so the defaults are stored once, as a compression dictionary, and a stored document
 * takes little more than what differs from them. Nothing is interpreted: any document is restored exactly.
 *
 * Rows need the dictionary they were written with. Never change or remove a file in `settingsDictionaries`: to follow
 * new defaults, add the next number and raise `CURRENT_DICTIONARY`.
 */
const CURRENT_DICTIONARY = 1;
const DICTIONARIES = path.resolve(__dirname, '../settingsDictionaries');
/** Far above what validation lets in, so that a damaged row can't use up the memory. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** @type {Map<number, Buffer>} */
const dictionaries = new Map();

/**
 * @param {string} json
 * @returns {{ dictionary: number, content: Buffer }}
 */
function encode(json) {
  const content = zstdCompressSync(json, {
    dictionary: getDictionary(CURRENT_DICTIONARY),
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  return { dictionary: CURRENT_DICTIONARY, content };
}

/**
 * Throws if the content is damaged or belongs to another dictionary.
 * @param {{ dictionary: number, content: Buffer }} row
 * @returns {string}
 */
function decode({ dictionary, content }) {
  return zstdDecompressSync(content, { dictionary: getDictionary(dictionary), maxOutputLength: MAX_OUTPUT }).toString();
}

function getDictionary(id) {
  if (!dictionaries.has(id)) {
    // Written again without whitespace, as documents are, so that formatting the file doesn't change the dictionary.
    dictionaries.set(id, Buffer.from(JSON.stringify(require(path.join(DICTIONARIES, `${id}.json`)))));
  }
  return dictionaries.get(id);
}

module.exports = { encode, decode, getDictionary, CURRENT_DICTIONARY };
