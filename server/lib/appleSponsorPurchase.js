const fs = require('node:fs');
const path = require('node:path');
const { Environment, SignedDataVerifier, Type, AppStoreServerAPIClient } = require('@apple/app-store-server-library');
const { TIER_ORDER } = require('../../shared/sponsorTiers');
const { bundleId, purchaseExpiry, invalidPurchase } = require('./sponsorPurchase');

const roots = [fs.readFileSync(path.join(__dirname, '../certificates/AppleRootCA-G3.cer'))];
const verifiers = new Map();

module.exports = { verifyAppleSponsorPurchase, refreshAppleSponsorPurchase, askAppStore, verifier, tokenEnvironment };

async function verifyAppleSponsorPurchase(token, tier) {
  const purchase = await verifyTransaction(token, tier);
  if (purchase.revocationDate != null) throw invalidPurchase();
  return {
    orderId: `appstore:${purchase.environment}:${purchase.transactionId}`,
    purchaseState: 0,
    purchaseDate: purchase.purchaseDate,
    sandbox: purchase.environment === Environment.SANDBOX,
  };
}

async function refreshAppleSponsorPurchase(orderId, tier) {
  const match = typeof orderId === 'string' && /^appstore:(Production|Sandbox):([0-9]+)$/.exec(orderId);
  if (!match) throw invalidPurchase();
  const [, environment, transactionId] = match;
  const { signedTransactionInfo } = await askAppStore(environment, (client) => client.getTransactionInfo(transactionId));
  const purchase = await verifyTransaction(signedTransactionInfo, tier, environment);
  if (purchase.transactionId !== transactionId) throw invalidPurchase();
  return {
    orderId,
    purchaseState: purchase.revocationDate == null ? 0 : 1,
    reason: purchase.revocationDate == null ? null : 'APPLE_REFUND_OR_REVOCATION',
    purchaseTimeMillis: String(purchase.purchaseDate),
  };
}

/**
 * Asks the App Store Server API, for up to 30 seconds. What it answers is signed and still has to be verified.
 * @template T
 * @param {string} environment
 * @param {(client: AppStoreServerAPIClient) => Promise<T>} request
 * @returns {Promise<T>}
 */
async function askAppStore(environment, request) {
  const { APPLE_STORE_PRIVATE_KEY, APPLE_STORE_KEY_ID, APPLE_STORE_ISSUER_ID } = process.env;
  if (!APPLE_STORE_PRIVATE_KEY || !APPLE_STORE_KEY_ID || !APPLE_STORE_ISSUER_ID) {
    throw Object.assign(new Error('App Store Server API is not configured'), { code: 'APPLE_STORE_CONFIG_MISSING' });
  }
  const client = new AppStoreServerAPIClient(APPLE_STORE_PRIVATE_KEY, APPLE_STORE_KEY_ID, APPLE_STORE_ISSUER_ID, bundleId, environment);
  const baseUrl = environment === Environment.SANDBOX ? 'https://api.storekit-sandbox.apple.com' : 'https://api.storekit.apple.com';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Apple transaction lookup timed out'), { code: 'ETIMEDOUT' })), 30000);
  // Use the SDK's transport hook so abort also interrupts reading the response body.
  client.makeFetchRequest = (pathname, query, method, body, headers) =>
    fetch(`${baseUrl}${pathname}?${query}`, { method, body, headers, signal: controller.signal });
  try {
    return await request(client);
  } finally {
    clearTimeout(timer);
  }
}

async function verifyTransaction(token, tier, environment) {
  if (typeof token !== 'string' || token.length > 32768 || !TIER_ORDER.includes(tier)) throw invalidPurchase();
  const purchase = await verifier(environment ?? tokenEnvironment(token)).verifyAndDecodeTransaction(token);
  if (
    purchase.productId !== tier ||
    purchase.type !== Type.CONSUMABLE ||
    typeof purchase.transactionId !== 'string' ||
    !purchase.transactionId ||
    (purchase.quantity ?? 1) !== 1
  )
    throw invalidPurchase();
  purchaseExpiry(purchase.purchaseDate);
  return purchase;
}

function tokenEnvironment(token) {
  // This untrusted hint only selects a verifier; that verifier checks the signed
  // environment, bundle, certificate chain and signature before we use any data.
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    // Notifications have it next to what they are about.
    const { environment } = payload.data ?? payload.summary ?? payload.appData ?? payload;
    if (environment === Environment.SANDBOX || payload.externalPurchaseToken?.externalPurchaseId?.startsWith('SANDBOX')) {
      return Environment.SANDBOX;
    }
  } catch {
    // Malformed JWS is rejected by the production verifier below.
  }
  return Environment.PRODUCTION;
}

/** Without `online`, a certificate that Apple has revoked is accepted, so nothing may be trusted because of that alone. */
function verifier(environment, online = true) {
  const key = `${environment} ${online}`;
  if (!verifiers.has(key)) verifiers.set(key, new SignedDataVerifier(roots, online, environment, bundleId, 6815644799));
  return verifiers.get(key);
}
