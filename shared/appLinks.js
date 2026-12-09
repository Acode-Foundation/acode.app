const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.foxdebug.acodefree';
const APP_STORE_APP_ID = '6815644799';
const APP_STORE_URL = `https://apps.apple.com/app/id${APP_STORE_APP_ID}`;
const TESTFLIGHT_URL = 'https://testflight.apple.com/join/qttCCWSb';
// App Store Connect provider token (Apps > App Analytics > Sources > Campaign link generator: the `pt` value).
// App Store Connect ignores the campaign (`ct`) without it.
const APP_STORE_PROVIDER_TOKEN = '128582400';

/**
 * Google Play listing link that Play Console attributes to this site
 * (Statistics / Store listing acquisition, "UTM tagged" traffic).
 * @param {string} campaign Where the link is, e.g. `home` or a landing page slug.
 */
function playStoreLink(campaign) {
  const referrer = new URLSearchParams({ utm_source: 'acode.app', utm_medium: 'website', utm_campaign: campaign });
  return `${PLAY_STORE_URL}&referrer=${encodeURIComponent(referrer.toString())}`;
}

/**
 * App Store listing link that App Store Connect attributes to a campaign
 * (App Analytics > Campaigns). Returns the plain listing if the provider token is ever cleared.
 * @param {string} campaign Where the link is (App Store Connect keeps 40 characters).
 */
function appStoreLink(campaign) {
  if (!APP_STORE_PROVIDER_TOKEN) return APP_STORE_URL;
  const params = new URLSearchParams({ pt: APP_STORE_PROVIDER_TOKEN, ct: String(campaign).slice(0, 40), mt: '8' });
  return `${APP_STORE_URL}?${params}`;
}

module.exports = {
  PLAY_STORE_URL,
  APP_STORE_APP_ID,
  APP_STORE_URL,
  TESTFLIGHT_URL,
  playStoreLink,
  appStoreLink,
};
