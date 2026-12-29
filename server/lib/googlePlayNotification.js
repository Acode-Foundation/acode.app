const StoreNotificationError = require('./storeNotificationError');
const storeEventTime = require('./storeEventTime');
const log = require('./log')('store');

const KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
/** In seconds, like the libraries of Google. Pub/Sub can send a token until it expires. */
const CLOCK_TOLERANCE = 300;
/** Of loading the keys, not of the token. */
const KEY_ERRORS = ['ERR_JOSE_GENERIC', 'ERR_JWKS_INVALID', 'ERR_JWKS_TIMEOUT'];
const ONE_TIME_EVENTS = { 1: 'purchased', 2: 'cancelled', 3: 'rewarded' };
const REFUND_EVENTS = { 1: 'refunded', 2: 'partly refunded' };
let googleKeys;

module.exports = { verifyPushToken, readGooglePlayNotification, logGooglePlayEvent };

/**
 * Checks that a request is from our Pub/Sub subscription, by the token that Google signs for its service account.
 * @param {string | undefined} authorization the header
 * @throws {StoreNotificationError}
 */
async function verifyPushToken(authorization) {
  const { GOOGLE_PLAY_PUSH_AUDIENCE: audience, GOOGLE_PLAY_PUSH_EMAIL: email } = process.env;
  if (!audience || !email) throw new StoreNotificationError(503, 'Notifications of Google Play are not configured.');
  const [, token] = /^Bearer (\S+)$/i.exec(authorization || '') || [];
  if (!token) throw new StoreNotificationError(401, 'Not sent by Google Play.');

  const { createRemoteJWKSet, errors, jwtVerify } = await import('jose');
  googleKeys ??= createRemoteJWKSet(new URL(KEYS_URL));
  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, googleKeys, {
      algorithms: ['RS256'],
      issuer: ISSUERS,
      audience,
      requiredClaims: ['exp'],
      clockTolerance: CLOCK_TOLERANCE,
    }));
  } catch (error) {
    // The signature is checked before the claims.
    if (error.claim) throw notForUs(error.claim, error);
    if (error instanceof errors.JOSEError && !KEY_ERRORS.includes(error.code)) {
      throw new StoreNotificationError(401, 'Not sent by Google Play.', error);
    }
    throw new StoreNotificationError(503, 'The keys of Google can’t be loaded right now.', error);
  }
  // Anyone can get a token from Google for any audience, but not for our service account.
  if (claims.email !== email || claims.email_verified !== true) throw notForUs('email');
}

/** Names the claim, because a wrong setting of the subscription or of this server looks the same as a stranger. */
function notForUs(claim, cause) {
  return new StoreNotificationError(401, `Signed by Google, but not for this webhook (${claim}).`, cause);
}

/**
 * Reads the message of Pub/Sub. Only call this after `verifyPushToken`. One that can't be read is accepted, because
 * sending it again won't change that.
 * @param {unknown} body
 * @returns {object | undefined} the notification
 * @throws {StoreNotificationError}
 */
function readGooglePlayNotification(body) {
  // Every event would look like this, so Pub/Sub has to keep them until the subscription is corrected.
  if (!body?.message) throw new StoreNotificationError(503, 'Not a message of Pub/Sub. Is payload unwrapping turned on?');
  try {
    return JSON.parse(Buffer.from(body.message.data, 'base64').toString('utf8')) ?? {};
  } catch {
    log.warn('Unreadable notification of Google Play ignored');
  }
}

/** Only what happened to which product, never the order id or the token. Google doesn't name the product of a refund. */
function logGooglePlayEvent(notification) {
  const { packageName, eventTimeMillis, oneTimeProductNotification: product, voidedPurchaseNotification: voided } = notification;
  let event;
  if (product) event = ONE_TIME_EVENTS[product.notificationType] ?? `type ${product.notificationType}`;
  else if (voided) event = REFUND_EVENTS[voided.refundType] ?? `refunded (type ${voided.refundType})`;
  else if (notification.testNotification) event = 'test';
  else event = Object.keys(notification).find((key) => key.endsWith('Notification')) ?? 'unknown';
  log.info('Google Play event', { event, product: product?.sku, app: packageName, time: storeEventTime(eventTimeMillis) });
}
