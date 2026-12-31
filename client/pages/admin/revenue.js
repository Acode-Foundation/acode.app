import createRefreshButton from 'components/refreshButton';
import { Notice, Toolbar } from 'components/ui';
import createBoard, { barList } from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyAmountsConfig, monthlyAmountsConfig } from 'components/ui/charts';
import Segments from 'components/ui/segments';
import { BOARDS } from 'components/ui/skeleton';
import { formatCompactNumber, formatRupees } from 'lib/formatNumber';
import { fromNow } from 'lib/relativeTime';

const PERIODS = {
  1: { label: '1 day', name: 'Today so far', bars: 14 },
  7: { label: '7 days', name: 'Last 7 days', before: 'vs 7 before', bars: 7 },
  30: { label: '30 days', name: 'Last 30 days', before: 'vs 30 before', bars: 30 },
  365: { label: '1 year', name: 'Last 365 days', before: 'vs 365 before' },
};
const PRODUCTS = [
  { key: 'plugins', label: 'Plugins', color: '#3987e5' },
  { key: 'pro', label: 'Pro', color: '#199e70' },
  { key: 'sponsors', label: 'Sponsors', color: '#c98500' },
];
const OTHER = { key: 'other', label: 'Other', color: '#8a8a8f' };
/** Together they are the revenue. */
const PARTS = [
  { key: 'profit', label: 'Profit', color: '#199e70' },
  { key: 'fees', label: 'Fees', color: '#d95926' },
  { key: 'developers', label: 'Developers', color: '#3987e5' },
];
const STORES = { play: 'Google Play', apple: 'App Store', website: 'Website' };

/** The products of revenue charts. The last one is only there if it was ever sold. @param {object[]} rows */
export const revenueSeries = (rows) => (rows.some(({ other }) => other) ? [...PRODUCTS, OTHER] : PRODUCTS);

/** Revenue and profit of everything that is sold, for the chosen period. */
export default function Revenue({ signal }) {
  let period = '30';
  let data = null;
  let usdRate = null;
  const board = createBoard({ signal, skeleton: BOARDS.revenue });
  const state = <p className='panel-note' />;
  const notices = <div className='panel-list' hidden={true} />;
  const root = (
    <div>
      <Toolbar>
        <Segments
          label='Period'
          options={Object.entries(PERIODS).map(([id, { label }]) => [id, label])}
          value={period}
          onChange={(value) => {
            period = value;
            if (data) render();
          }}
        />
        {state}
      </Toolbar>
      {notices}
      {board.root}
    </div>
  );
  const refresh = createRefreshButton({ label: 'Refresh revenue', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Revenue is what customers paid, after refunds. Profit is what is left after the fees of the stores and Razorpay and the shares of plugin developers. Running costs, such as servers, are not included. Days are in UTC, and today counts as one of them. Sales include those that were refunded later.',
    'Sales on Google Play come from its reports, also those that the app never told the server about. The amounts of a month are exact once Google publishes its earnings report, a few days after the month. Until then prices are converted with the exchange rate of today and the fee is an estimate of 16.8%, so the numbers can still change by a few percent.',
    'Pro in the App Store is counted from the notifications of Apple, including tax. Its fee is assumed to be 15%, and Razorpay’s 2.4%, or 3.5% for payments from abroad. Sponsorships in the App Store count with the price of their tier.',
    'Developers get 70% of a plugin sale on the website, 85% of what Google pays out, and a small amount per download. Finished months use what they were credited.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    try {
      const [res, rate] = await Promise.all([
        fetch('/api/admin/insights/revenue', { signal }),
        fetch('/api/admin/exchange-rate/usd', { signal })
          .then((answer) => (answer.ok ? answer.json() : null))
          .catch(() => null),
      ]);
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const latest = await res.json();
      if (signal.aborted) return false;
      data = latest;
      usdRate = Number(rate?.rate) > 0 ? Number(rate.rate) : null;
      render();
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load the revenue', error);
      if (!data) board.showError('Failed to load the revenue. Refresh to try again.');
      return false;
    }
  }

  function render() {
    const { stores } = data;
    // The older one, so that it never says more than is true.
    const synced = [stores.google.syncedAt, stores.apple.syncedAt].filter(Boolean).sort()[0];
    state.textContent = synced ? `Store sales updated ${fromNow(new Date(synced))}` : '';
    notices.replaceChildren(...warnings(stores, data.periods[period].current.unknownOrders));
    notices.hidden = !notices.children.length;
    board.update(createItems(data.periods[period], PERIODS[period]));
  }

  function createItems({ current, previous }, { name, before, bars }) {
    const compared = before ? `${name} ${before}` : name;
    const developers = current.developers + current.downloads;
    const share = (amount) => (current.revenue > 0 ? `${Math.round((amount / current.revenue) * 100)}% of revenue` : 'No revenue yet');
    // Today is not over, so a trend would always point down.
    const compare = (key) =>
      before
        ? { trend: { count: current[key], previous: previous[key] }, note: compared }
        : { note: `Today, ${formatRupees(previous[key])} yesterday` };
    const cards = {
      revenue: { title: 'Revenue', value: current.revenue, icon: 'attach_money', ...compare('revenue') },
      profit: { title: 'Profit', value: current.profit, icon: 'trending_up', tone: current.profit < 0 ? 'bad' : undefined, ...compare('profit') },
      margin: {
        title: 'Profit margin',
        text: current.revenue > 0 ? `${Math.round((current.profit / current.revenue) * 100)}%` : '—',
        icon: 'published_with_changes',
        currency: false,
        note:
          previous.revenue > 0 ? `${Math.round((previous.profit / previous.revenue) * 100)}% ${before ? 'in the period before' : 'yesterday'}` : name,
      },
      fees: { title: 'Fees', value: current.fees, icon: 'store', note: share(current.fees) },
      developers: { title: 'For developers', value: developers, icon: 'account_balance', tab: 'payments', note: share(developers) },
      sales: {
        title: 'Sales',
        value: current.orders,
        currency: false,
        icon: 'shopping_cart',
        note: `${current.refunds.toLocaleString()} ${current.refunds === 1 ? 'refund' : 'refunds'}, ${name.toLowerCase()}`,
      },
    };
    // Another period starts with all of its bars again.
    const chart = (series) => {
      const config = bars ? dailyAmountsConfig(data.daily, series, bars) : monthlyAmountsConfig(data.monthly, series);
      return { ...config, zoom: { ...config.zoom, source: period } };
    };
    const products = [...PRODUCTS, ...(current.products.other.some(({ revenue, orders }) => revenue || orders) ? [OTHER] : [])];
    return [
      ...Object.entries(cards).map(([id, props]) => ({ id: `card-${id}`, node: <Card currency={true} usdRate={usdRate} {...props} /> })),
      {
        id: 'profit',
        wide: true,
        chart: { title: 'Revenue and profit', text: 'A whole bar is the revenue', config: () => chart(PARTS) },
      },
      {
        id: 'products',
        wide: true,
        chart: {
          title: 'Revenue by product',
          text: 'From the stores and the website',
          config: () => chart(revenueSeries(bars ? data.daily : data.monthly)),
        },
      },
      ...products.map(({ key, label }) => ({ id: `product-${key}`, node: sourceList(label, current.products[key], name) })),
      {
        id: 'split',
        node: barList({
          title: 'Where the revenue goes',
          text: name,
          rows: [
            ['Profit', current.profit],
            ['Fees of stores and Razorpay', current.fees],
            ['Developers, for sales', current.developers],
            ['Developers, for downloads', current.downloads],
          ].map(([row, value]) => ({ name: row, value, text: formatRupees(value), note: shareOf(value, current.revenue) })),
        }),
      },
    ];
  }
}

/** One product in each place where it is sold. */
function sourceList(label, sources, period) {
  const total = (key) => sources.reduce((sum, source) => sum + source[key], 0);
  return barList({
    title: label,
    text: `${period}: ${formatRupees(total('revenue'))}, ${formatRupees(total('profit'))} profit`,
    rows: sources.map(({ store, revenue, profit, orders }) => ({
      name: `${STORES[store]} · ${orders.toLocaleString()} ${orders === 1 ? 'sale' : 'sales'}`,
      value: revenue,
      text: formatRupees(revenue),
      // Short, so that a phone has room for the names.
      note: `${formatCompactNumber(profit, { currency: true })} profit`,
    })),
  });
}

const shareOf = (value, revenue) => (revenue > 0 ? `${Math.round((value / revenue) * 100)}%` : '');

/** They are loaded every three hours. */
const isOld = (syncedAt) => Date.now() - Date.parse(syncedAt) > 86_400_000;

/** What is missing in the numbers. */
function warnings({ loading, google, apple }, unknownOrders) {
  const texts = [];
  const isComplete = google.syncedAt && google.hasThisMonth && google.hasOlderMonths && apple.syncedAt;
  if (loading && !isComplete) {
    texts.push('Sales in the stores are being loaded, so Pro is not complete yet. Refresh this tab in a few minutes.');
  } else if (!google.syncedAt) {
    const stores = apple.syncedAt ? 'on Google Play' : 'on Google Play and in the App Store';
    texts.push(`Pro ${stores} is missing until its sales are loaded, which is tried every three hours. Problems are in the Logs tab.`);
  } else {
    const months = [!google.hasThisMonth && 'this month', !google.hasOlderMonths && 'some older months'].filter(Boolean).join(' and ');
    if (months) texts.push(`Pro on Google Play is missing for ${months}, because its sales are not loaded yet. Problems are in the Logs tab.`);
    // Loading them can work and find nothing.
    if (!apple.syncedAt)
      texts.push('Pro in the App Store is missing: Apple has not reported a sale yet, or loading failed, which is in the Logs tab.');
  }
  if (google.syncedAt && isOld(google.syncedAt)) {
    texts.push(`Sales on Google Play could not be updated since ${fromNow(new Date(google.syncedAt))}. The reason is in the Logs tab.`);
  }
  if (apple.syncedAt && isOld(apple.syncedAt)) {
    texts.push(`Pro in the App Store could not be updated since ${fromNow(new Date(apple.syncedAt))}. The reason is in the Logs tab.`);
  }
  if (unknownOrders) {
    const orders = `${unknownOrders.toLocaleString()} plugin ${unknownOrders === 1 ? 'order' : 'orders'}`;
    texts.push(`${orders} on the website in another currency have no amount in INR, so they count as ₹0 here.`);
  }
  return texts.map((text) => <Notice tone='warning' text={text} />);
}
