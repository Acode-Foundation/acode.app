import fs from 'node:fs';
import { isEnabled, PACKAGES, restoreSnapshots, TEST_ID, TEST_TITLE, takeSnapshots } from '../integration/playTestProduct';

const [PAID, FREE] = PACKAGES;
const product = (title, price = '50') => ({
  listings: [{ languageCode: 'en-US', title }],
  purchaseOptions: [{ purchaseOptionId: 'default', regionalPricingAndAvailabilityConfigs: [{ regionCode: 'IN', price: { units: price } }] }],
  regionsVersion: { version: '2025/03' },
});
function fakeApi(products) {
  const get = vi.fn(async ({ packageName }) => {
    if (products[packageName]) return { data: products[packageName] };
    throw Object.assign(new Error('Not found'), { code: 404 });
  });
  return { monetization: { onetimeproducts: { get, patch: vi.fn(async () => {}) } } };
}

it('runs only when it is switched on', () => {
  expect([{}, { GOOGLE_PLAY_WRITE_TESTS: '1' }, { GOOGLE_PLAY_WRITE_TESTS: 'false' }].some(isEnabled)).toBe(false);
  expect(isEnabled({ GOOGLE_PLAY_WRITE_TESTS: 'true' })).toBe(true);
});

it('uses its own product and never picks a plugin from the database', () => {
  const source = fs.readFileSync('tests/integration/sku-lifecycle.test.js', 'utf8');
  expect(source).toContain(`const plugin = { id: TEST_ID, name: TEST_TITLE };`);
  expect(source).not.toMatch(/sqlite|SELECT/);
  expect(TEST_ID).toBe('acode.integration.test.product');
});

it.each([[product('SQL Browser')], [{ ...product(''), listings: [] }]])('refuses a product that is not the test product', async (other) => {
  const api = fakeApi({ [PAID]: product(TEST_TITLE), [FREE]: other });
  await expect(takeSnapshots(api, 'sku')).rejects.toThrow('Nothing was changed');
  expect(api.monetization.onetimeproducts.patch).not.toHaveBeenCalled();
});

it('stops when Google Play cannot be read', async () => {
  const api = fakeApi({});
  api.monetization.onetimeproducts.get.mockRejectedValue(Object.assign(new Error('Forbidden'), { code: 403 }));
  await expect(takeSnapshots(api, 'sku')).rejects.toThrow('Forbidden');
});

it('puts names and prices back in every app, also when one fails', async () => {
  // The name of an interrupted run is still recognized.
  const paid = product(`${TEST_TITLE} [TEST 1]`, '70');
  const free = product(TEST_TITLE, '80');
  const api = fakeApi({ [PAID]: paid, [FREE]: free });
  const snapshots = await takeSnapshots(api, 'sku');
  const { patch } = api.monetization.onetimeproducts;
  patch.mockRejectedValueOnce(new Error('Offline'));
  await expect(restoreSnapshots(api, 'sku', snapshots)).rejects.toThrow(`${PAID}: Offline`);
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0]).toMatchObject({
    packageName: FREE,
    productId: 'sku',
    'regionsVersion.version': '2025/03',
    requestBody: { listings: free.listings, purchaseOptions: free.purchaseOptions },
  });
});

it('leaves a product that the tests created', async () => {
  const api = fakeApi({});
  await restoreSnapshots(api, 'sku', await takeSnapshots(api, 'sku'));
  expect(api.monetization.onetimeproducts.patch).not.toHaveBeenCalled();
});
