const downloadReport = require('./downloadGr');
const { acknowledgeGooglePurchase, purchaseErrorReason } = require('./googlePurchase');
const log = require('./log')('store');

const DAY = 86_400_000;

/**
 * Acknowledges the sales of the last days in Google's sales report that the webhook missed. The report has every product, also
 * those that aren't stored here, and Google updates it several times a day.
 * @param {import('googleapis').androidpublisher_v3.Androidpublisher} androidpublisher
 * @throws {Error} if a sale can't be acknowledged, or the report is too old to find them in time
 */
async function acknowledgeSales(androidpublisher) {
  const now = Date.now();
  const since = now - 4 * DAY;
  const sales = [];
  // Two of them at the start of a month.
  for (const month of new Set([since, now].map((time) => new Date(time).toISOString().slice(0, 7)))) {
    sales.push(...(await downloadReport(...month.split('-').map(Number), 'sales')));
  }
  const soldAt = (sale) => Number(sale['Order Charged Timestamp']) * 1000;
  let failed = 0;
  for (const sale of sales) {
    const { 'Order Number': orderId, 'Package ID': packageName, 'SKU ID': productId } = sale;
    const isProduct = productId && sale['Product Type'] !== 'Subscription';
    if (!isProduct || sale['Financial Status'] !== 'Charged' || soldAt(sale) < since) continue;
    try {
      const { data: order } = await androidpublisher.orders.get({ packageName, orderId });
      await acknowledgeGooglePurchase(androidpublisher, { packageName, productId, token: order.purchaseToken });
    } catch (error) {
      failed += 1;
      log.error('Sale not acknowledged on Google Play', { error: purchaseErrorReason(error), product: productId });
    }
  }
  const problems = [];
  if (failed) problems.push(`${failed} sales can’t be acknowledged at Google Play.`);
  // Also if the report is missing or its columns were renamed. There are sales every day.
  if (!sales.some((sale) => soldAt(sale) > now - 2 * DAY)) problems.push('The sales report of Google Play has no recent sales.');
  if (problems.length) throw new Error(problems.join(' '));
}

module.exports = acknowledgeSales;
