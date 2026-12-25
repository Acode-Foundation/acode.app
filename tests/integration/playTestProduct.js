/**
 * The only Google Play product that the integration tests may change. No plugin uses this id, so nobody can buy it
 * in the app. Google Play has no test environment: whatever is changed here is live.
 */
export const TEST_ID = 'acode.integration.test.product';
export const TEST_TITLE = 'Acode Integration Test';
export const PACKAGES = ['com.foxdebug.acode', 'com.foxdebug.acodefree'];

/** The tests write to Google Play, so they only run when asked for by name. */
export function isEnabled(env = process.env) {
  return env.GOOGLE_PLAY_WRITE_TESTS === 'true';
}

/**
 * Reads the test product in every app before anything is changed. A SKU is only a short hash of the plugin id, so this
 * refuses to go on if the product turns out to be something else.
 * @param {object} api androidpublisher client
 * @param {string} sku
 * @returns {Promise<Map<string, object|null>>} the product per app, null where it doesn't exist yet
 */
export async function takeSnapshots(api, sku) {
  const snapshots = new Map();
  for (const packageName of PACKAGES) {
    const product = await read(api, packageName, sku);
    const titles = product?.listings?.map(({ title }) => title) ?? [];
    if (product && !(titles.length && titles.every((title) => title?.startsWith(TEST_TITLE)))) {
      throw new Error(`${sku} in ${packageName} is "${titles.join(', ')}", not the test product. Nothing was changed.`);
    }
    snapshots.set(packageName, product);
  }
  return snapshots;
}

/**
 * Puts the names and prices back. Tries every app, also when one fails. A product that the tests created stays, as the
 * test product of later runs.
 * @param {object} api androidpublisher client
 * @param {string} sku
 * @param {Map<string, object|null>} snapshots
 */
export async function restoreSnapshots(api, sku, snapshots) {
  const failures = [];
  for (const [packageName, product] of snapshots) {
    if (!product) continue;
    try {
      const { listings, purchaseOptions, regionsVersion } = product;
      await api.monetization.onetimeproducts.patch({
        packageName,
        productId: sku,
        updateMask: 'listings,purchaseOptions',
        'regionsVersion.version': regionsVersion?.version,
        requestBody: { packageName, productId: sku, listings, purchaseOptions },
      });
    } catch (error) {
      failures.push(`${packageName}: ${error.message}`);
    }
  }
  if (failures.length) throw new Error(`Could not restore ${sku}. ${failures.join('; ')}`);
}

async function read(api, packageName, productId) {
  try {
    return (await api.monetization.onetimeproducts.get({ packageName, productId })).data;
  } catch (error) {
    if (Number(error.code) === 404) return null;
    throw error;
  }
}
