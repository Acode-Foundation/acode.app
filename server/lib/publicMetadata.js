const { APP_STORE_APP_ID, appStoreLink, playStoreLink } = require('../../shared/appLinks');
const { PLUGIN_DESCRIPTION_MAX_LENGTH, createPluginMetadataDescription } = require('../../shared/metadataText');

const DEFAULT_PUBLIC_ORIGIN = 'https://acode.app';
const DEFAULT_IMAGE_PATH = '/og/default.png';

function getPublicOrigin(host = process.env.HOST) {
  try {
    const url = new URL(host || DEFAULT_PUBLIC_ORIGIN);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return DEFAULT_PUBLIC_ORIGIN;
    return url.origin;
  } catch {
    return DEFAULT_PUBLIC_ORIGIN;
  }
}

function publicUrl(pathname, origin = getPublicOrigin()) {
  // A path like `//host/x` or `/\host/x` would otherwise resolve to another host.
  return new URL(pathname.replace(/^[/\\]+/, '/'), `${getPublicOrigin(origin)}/`).href;
}

function createMetadataContext(metadata, { canonicalPath, imagePath, origin = getPublicOrigin(), storeCampaign = 'website' }) {
  const publicOrigin = getPublicOrigin(origin);
  return {
    ...metadata,
    canonical_url: publicUrl(canonicalPath, publicOrigin),
    image_url: publicUrl(imagePath || metadata.image_path || DEFAULT_IMAGE_PATH, publicOrigin),
    app_store_app_id: APP_STORE_APP_ID,
    app_store_url: appStoreLink(storeCampaign),
    play_store_url: playStoreLink(storeCampaign),
  };
}

function createPluginDescription(markdown, fallback) {
  return createPluginMetadataDescription(markdown, fallback);
}

function localizeStructuredData(schema, origin = getPublicOrigin()) {
  if (!schema) return null;
  const publicOrigin = getPublicOrigin(origin);
  const value = typeof schema === 'string' ? JSON.parse(schema) : schema;
  return JSON.stringify(rewriteUrls(value, publicOrigin));
}

function rewriteUrls(value, publicOrigin) {
  if (Array.isArray(value)) return value.map((item) => rewriteUrls(item, publicOrigin));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteUrls(item, publicOrigin)]));
  }
  return rewritePublicUrl(value, publicOrigin);
}

function rewritePublicUrl(value, publicOrigin) {
  if (typeof value !== 'string') return value;

  try {
    const url = new URL(value);
    if (url.origin !== DEFAULT_PUBLIC_ORIGIN || url.username || url.password) return value;

    const suffix = `${url.pathname}${url.search}${url.hash}`;
    const localizedSuffix = suffix === '/' && !value.endsWith('/') ? '' : suffix;
    return `${publicOrigin}${localizedSuffix}`;
  } catch {
    return value;
  }
}

function detailError(heading, parentPath, parentLabel) {
  return {
    title: `${heading} - Acode`,
    description: heading,
    robots: 'noindex, follow',
    detail: { heading, parentPath, parentLabel },
  };
}

module.exports = {
  detailError,
  DEFAULT_PUBLIC_ORIGIN,
  MAX_PLUGIN_DESCRIPTION_LENGTH: PLUGIN_DESCRIPTION_MAX_LENGTH,
  createMetadataContext,
  createPluginDescription,
  getPublicOrigin,
  localizeStructuredData,
  publicUrl,
};
