import fs from 'node:fs';
import vm from 'node:vm';
import currencyMap from '../../server/lib/currencyMap';
import escapeHtml from '../../server/lib/escapeHtml';

const MARKUP = `<a href="https://evil.test">Tom & Jerry's</a><img src=x>`;
const ESCAPED = '&lt;a href=&quot;https://evil.test&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;&lt;img src=x&gt;';

/** Runs the real module on a paid plugin order and returns the arguments of its email. */
async function notify(file, plugin) {
  const sendEmail = vi.fn(async () => {});
  const order = { user_id: 7, plugin_id: 'test.plugin', product_type: 'plugin', amount: 14900, currency: 'INR' };
  const dependencies = {
    '../entities/plugin': { get: async () => [plugin] },
    '../entities/user': { get: async () => [{ email: 'buyer@example.test', name: 'Buyer' }] },
    '../entities/razorpayOrder': { PRODUCT_PRO: 'acode_pro', PRODUCT_SPONSOR: 'sponsor', get: async () => [order] },
    './sendEmail': sendEmail,
    './escapeHtml': escapeHtml,
    './helpers': { formatAmount: (amount) => amount.toFixed(2) },
    './currencyMap': currencyMap,
    './log': () => ({ error() {} }),
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(new URL(`../../server/lib/${file}.js`, import.meta.url), 'utf8'), {
    module,
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unmocked dependency: ${name}`);
      return dependencies[name];
    },
  });
  await module.exports('pay_1');
  expect(sendEmail).toHaveBeenCalledOnce();
  return sendEmail.mock.calls[0];
}

describe.each([
  ['notifyPurchase', 'Thank you for your purchase!', "You've successfully purchased", ' for ₹149.00.<br><br>'],
  ['notifyRefund', "We're sorry to see you go", 'Your refund for', ' has been initiated'],
])('%s', (file, subject, before, after) => {
  it('escapes the plugin name and keeps the HTML of the message', async () => {
    const plugin = { name: MARKUP };
    const [email, name, sentSubject, message] = await notify(file, plugin);
    expect([email, name, sentSubject]).toEqual(['buyer@example.test', 'Buyer', subject]);
    expect(message).toContain(`${before} <strong>${ESCAPED}</strong>${after}`);
    expect(message).not.toContain('<a href="https://evil.test">');
    expect(message).not.toContain('<img');
    expect(message).toContain('<a href="https://acode.app/contact">acode.app/contact</a>');
    expect(plugin.name).toBe(MARKUP);
  });

  it('leaves an ordinary name as it is', async () => {
    const [, , , message] = await notify(file, { name: 'Prettier – Code formatter' });
    expect(message).toContain(`${before} <strong>Prettier – Code formatter</strong>${after}`);
  });

  it('names a plugin that no longer exists in general words', async () => {
    const [, , , message] = await notify(file, undefined);
    expect(message).toContain(`${before} <strong>a plugin</strong>${after}`);
  });
});
