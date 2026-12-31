/** Where Pro can be bought outside of the website, and what the order ids of these stores look like. */
const STORES = {
  app_store: {
    label: 'App Store',
    pattern: /^[A-Z0-9]{8,16}$/,
    example: 'MK5L2XWXYZ',
    where: 'It is in the receipt that Apple emailed you, and in your purchase history on the App Store.',
  },
  google_play: {
    label: 'Google Play',
    pattern: /^GPA\.\d{4}-\d{4}-\d{4}-\d{5}$/,
    example: 'GPA.1234-5678-9012-34567',
    where: 'It is in the receipt that Google Play emailed you, and in your order history on Google Play.',
  },
};

/** The website tells people the same limit. */
const MAX_RECEIPT_MB = 5;
const RECEIPT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

/**
 * The order id as the store writes it, so that the same order always has the same one.
 * @param {string} store
 * @param {unknown} text
 * @returns {string | null} null if the store has no such order ids
 */
function parseOrderId(store, text) {
  if (!Object.hasOwn(STORES, store) || typeof text !== 'string') return null;
  const orderId = text.replace(/\s+/g, '').toUpperCase();
  return STORES[store].pattern.test(orderId) ? orderId : null;
}

module.exports = { STORES, MAX_RECEIPT_MB, RECEIPT_TYPES, parseOrderId };
