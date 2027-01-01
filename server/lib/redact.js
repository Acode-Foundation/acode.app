const { stripVTControlCharacters } = require('node:util');

/** Matching takes longer the longer a text is, and anyone can send a long URL. */
const MAX_TEXT = 2000;
/** Characters that separate values, as they are written in URLs, also if they were encoded several times. */
const ENCODED = /%(?:25){0,3}(20|22|26|2f|3a|3d|3f|40)/gi;
/** The value after a name such as `password` or `client_secret`, also in quotes with spaces in it, or first in a list. */
const SECRET =
  /\b([\w-]{0,40}(?:token|password|passwd|secret|otp|authorization|cookie|signature|api[_-]?key))(\\{0,3}["']?\s{0,5}[=:]\s{0,5}(?:\[\s{0,5})?)(?:(\\{1,3})(["']).*?(?:(?<!\\)\3\4|$)|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|(?:(?:bearer|basic|token|digest)\s+)?[^\s"',}&]+)/gi;
/** The name and password in an address. */
const LOGIN = /:\/\/[^\s/@:]*:[^\s/@]+@/g;
/** Known by their form, so that they are found without a name in front. */
const TOKENS = [
  /\beyJ[\w-]{5,}\.[\w-]+(?:\.[\w-]*)?/g,
  /\bya29\.[\w.-]+/g,
  /\b[a-z]{20,30}\.AO-J1[\w-]+/g,
  /\brzp_(?:live|test)_\w+/g,
  /\bGPA\.[\d-]+(?:\.\.\d+)?/gi,
  // Of Razorpay, such as an order, a payment or a refund. Not words, such as `order_acknowledged`.
  /\b(?:order|pay|rfnd|cust|inv|plink|disp|setl)_(?=[a-z]*[A-Z\d])[A-Za-z\d]{10,}\b/g,
  // Transactions of the App Store, and cards. Shorter ones can be a time.
  /\b\d{15,}\b/g,
];

/**
 * Leaves out what could identify someone or give access, and puts the text on one line.
 * @param {unknown} value
 * @param {number} length The most characters to return
 */
function redact(value, length) {
  let text = String(value);
  // A word that was cut in half could be a secret that no longer looks like one.
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT).replace(/[^\s/]{1,200}$/, '…');
  // Invisible characters could hide a secret, start a new line, or turn the rest of the text around.
  text = stripVTControlCharacters(text)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\p{Cf}+/gu, '')
    // Also before decoding, because a password can contain such characters.
    .replace(LOGIN, '://[hidden]@')
    .replace(ENCODED, (_text, code) => String.fromCharCode(Number.parseInt(code, 16)))
    // A line break in the text of an object is printed as these two characters.
    .replace(/\\[nrt]/g, ' ')
    .replace(/[^\s"'()]+/g, withoutQuery)
    .replace(LOGIN, '://[hidden]@')
    .replace(/[^\s@"'<>(),;:/=]{1,64}@[^\s@"'<>(),;:/]{1,255}\.[a-z]{2,}/gi, '[email]')
    .replace(SECRET, '$1$2[hidden]')
    .replace(/\b((?:set-)?cookie["']?\s{0,5}:\s{0,5}).+/gi, '$1[hidden]')
    .replace(/\b(bearer\s+)[\w.~+/=-]{8,}/gi, '$1[hidden]')
    .replace(/\b((?:token|password|secret|otp)\s+)(?=[\w.-]*\d)[\w.-]{6,}/gi, '$1[hidden]');
  for (const pattern of TOKENS) text = text.replace(pattern, '[hidden]');
  return text
    .replace(/\+\d[\d -]{6,16}\d\b/g, '[phone]')
    .replace(/(?:::ffff:)?\b\d{1,3}(?:\.\d{1,3}){3}\b/gi, '[ip]')
    .replace(/(?:\b[0-9a-f]{1,4})?(?::[0-9a-f]{0,4}){3,7}\b/gi, '[ip]')
    .replace(/(?<![\w:])(?:[0-9a-f]{1,4})?::[0-9a-f]{1,4}(?![\w:])/gi, '[ip]')
    .replace(/[\w-]{24,}/g, (word) => (/\d/.test(word) && /[a-z]/i.test(word) ? '[hidden]' : word))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, length);
}

/** A web address without its query string and fragment. Other words stay the same. */
function withoutQuery(word) {
  return word.includes('://') ? word.split(/[?#]/, 1)[0] : word;
}

/** What is written as `%2F` and the like, as it is meant. For cleaners that run before `redact` and look for `/` or `:`. */
redact.decode = (value) => String(value).replace(ENCODED, (_text, code) => String.fromCharCode(Number.parseInt(code, 16)));

module.exports = redact;
