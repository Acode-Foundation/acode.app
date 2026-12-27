import createRefreshButton from 'components/refreshButton';
import createBoard, { barList, countRows, feed, pluginRows } from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig, monthlyAmountsConfig, providerStatusChartConfig } from 'components/ui/charts';
import { BOARDS } from 'components/ui/skeleton';
import { formatRupees } from 'lib/formatNumber';
import { since } from 'lib/relativeTime';
import watchLive from './live';
import createUserGrowth from './userGrowth';

const REVENUE = [
  { key: 'plugins', label: 'Plugins (website)', color: '#3987e5' },
  { key: 'googlePlay', label: 'Plugins (Google Play)', color: '#d95926' },
  { key: 'pro', label: 'Pro (website)', color: '#199e70' },
  { key: 'sponsors', label: 'Sponsors', color: '#c98500' },
];
const VOTES = {
  1: { name: 'thumb_up', label: 'Recommended', tone: 'good' },
  '-1': { name: 'thumb_down', label: 'Not recommended', tone: 'bad' },
};
const PROVIDERS = { google_play: 'Google Play', razorpay: 'Razorpay' };

export default function Dashboard({ signal }) {
  const board = createBoard({ signal, skeleton: BOARDS.dashboard });
  const { root } = board;
  const userGrowth = createUserGrowth({ board: () => board, days: 30, tab: 'users' });
  let data = null;
  const refresh = createRefreshButton({ label: 'Refresh dashboard', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Tap a card or the title of a chart to open its section. Days and months are in UTC. A trend compares the last 30 days with the 30 days before.',
    'Revenue is what customers paid, before store fees and developer payouts. Plugin orders on Google Play are the exception: once the earnings of a month are calculated, they count with what Google paid out, after its fee. Pro bought in the apps is not known to the server, and in-app sponsorships are counted at the price of their tier.',
  ];
  watchLive({
    topic: 'dashboard',
    isActive: () => Boolean(data) && root.isConnected,
    onData: (stats) => {
      data.stats = stats;
      board.update(createItems(data));
    },
    signal,
  });
  refresh.run(false);
  return root;

  async function load() {
    try {
      const [stats, analytics, insights, attention, rate] = await Promise.all([
        getJson('/api/admin/'),
        getJson('/api/admin/analytics'),
        getJson('/api/admin/insights/dashboard'),
        getJson('/api/admin/attention'),
        getJson('/api/admin/exchange-rate/usd').catch(() => null),
      ]);
      if (signal.aborted) return false;
      data = { stats, analytics, insights, attention, usdRate: Number(rate?.rate) > 0 ? Number(rate.rate) : null };
      board.update(createItems(data));
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load dashboard data', error);
      if (!data) board.showError('Failed to load dashboard data. Refresh to try again.');
      return false;
    }
  }

  async function getJson(url) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.json();
  }

  function createItems({ stats, analytics, insights, attention, usdRate }) {
    const { users, plugins, sponsors, payments, revenue, recent } = insights;
    const month = revenue.monthly.at(-1);
    const compared = 'Last 30 days vs 30 before';
    const cards = {
      users: { title: 'Total users', value: stats.users, icon: 'person', tab: 'users', note: `${users.today.toLocaleString()} joined today` },
      newUsers: { title: 'New users', value: users.month.count, trend: users.month, icon: 'person', tab: 'users', note: compared },
      revenue: {
        title: 'Revenue this month',
        value: REVENUE.reduce((total, { key }) => total + month[key], 0),
        currency: true,
        usdRate,
        icon: 'attach_money',
        tab: 'plugins',
        note: 'Plugins, Pro and sponsors',
      },
      downloads: {
        title: 'Plugin downloads',
        value: plugins.downloads.month.count,
        trend: plugins.downloads.month,
        icon: 'download',
        tab: 'plugins',
        note: compared,
      },
      updates: {
        title: 'Updates to review',
        value: attention.updates,
        icon: 'published_with_changes',
        tab: 'updates',
        note: 'Plugin versions waiting',
      },
      holds: { title: 'Earnings holds', value: attention.holds, icon: 'warning', tab: 'holds', note: 'Developer payouts on hold' },
      plugins: {
        title: 'Total plugins',
        value: stats.plugins,
        icon: 'extension',
        tab: 'plugins',
        note: `${plugins.status.approved.toLocaleString()} live, ${plugins.added.count.toLocaleString()} new in 30 days`,
      },
      pending: { title: 'Pending plugins', value: plugins.status.pending, icon: 'hourglass_empty', tab: 'plugins', note: 'Waiting for approval' },
      allDownloads: { title: 'All plugin downloads', value: stats.pluginDownloads, icon: 'download', tab: 'plugins', note: 'All time' },
      sales: {
        title: 'Plugin sales',
        value: stats.pluginSales,
        currency: true,
        usdRate,
        icon: 'shopping_cart',
        tab: 'plugins',
        note: `${revenue.orders.toLocaleString()} orders, all time`,
      },
      pro: {
        title: 'Pro sales, website',
        value: revenue.pro,
        currency: true,
        usdRate,
        icon: 'star',
        tab: 'subscriptions',
        note: `All time, ${users.pro.toLocaleString()} Pro accounts`,
      },
      sponsors: {
        title: 'Active sponsors',
        value: sponsors.active,
        icon: 'favorite',
        tab: 'sponsors',
        note: `${sponsors.total.toLocaleString()} sponsorships, all time`,
      },
      sponsorRevenue: {
        title: 'Sponsor revenue',
        value: sponsors.revenue,
        currency: true,
        usdRate,
        icon: 'favorite',
        tab: 'sponsors',
        note: 'All time',
      },
      paid: {
        title: 'Paid to developers',
        value: stats.amountPaid,
        currency: true,
        usdRate,
        icon: 'account_balance',
        tab: 'payments',
        note: `${payments.developers.toLocaleString()} developers, all time`,
      },
      unpaid: {
        title: 'Not paid out yet',
        value: payments.unpaid.amount,
        currency: true,
        usdRate,
        icon: 'payment',
        tab: 'payments',
        note: `Owed to ${payments.unpaid.developers.toLocaleString()} developers`,
      },
      signedIn: { title: 'Users who signed in', value: users.signedIn, icon: 'login', tab: 'users', note: 'Last 30 days' },
      developers: { title: 'Plugin developers', value: users.developers, icon: 'code-fork', tab: 'verification', note: `${users.verified} verified` },
      reviews: {
        title: 'Plugin reviews',
        value: plugins.reviews.total,
        icon: 'chat_bubble',
        tab: 'plugins',
        note: `${plugins.reviews.month.count.toLocaleString()} in the last 30 days`,
      },
    };
    const cardItems = Object.entries(cards).map(([id, props]) => ({ id: `card-${id}`, node: <Card {...props} /> }));
    return [
      // The most important ones, so that the first charts are not far down on a phone.
      ...cardItems.slice(0, 6),
      userGrowth(users.growth),
      {
        id: 'revenue',
        wide: true,
        chart: {
          title: 'Revenue per month',
          text: 'Income from plugins, Pro and sponsorships',
          tab: 'plugins',
          config: () => monthlyAmountsConfig(revenue.monthly, REVENUE),
        },
      },
      ...cardItems.slice(6),
      {
        id: 'downloads',
        wide: true,
        chart: {
          title: 'Plugin downloads per day',
          text: 'All plugins together, each counted once per device',
          tab: 'plugins',
          size: 'small',
          config: () => dailyCountConfig(plugins.downloads.daily, 'Downloads', '#199e70'),
        },
      },
      {
        id: 'payments',
        wide: true,
        chart: {
          title: 'Payouts per month',
          text: 'Earnings sent to plugin developers',
          tab: 'payments',
          size: 'small',
          config: () => monthlyAmountsConfig(payments.monthly, [{ key: 'payments', label: 'Paid out', color: '#3987e5' }]),
        },
      },
      {
        id: 'trending',
        node: barList({ title: 'Most downloaded plugins', text: 'Last 30 days', tab: 'plugins', rows: pluginRows(plugins.trending) }),
      },
      {
        id: 'selling',
        node: barList({
          title: 'Best selling plugins',
          text: 'By revenue, all time',
          tab: 'plugins',
          rows: pluginRows(plugins.bestSelling, ({ amount }) => formatRupees(amount), 'amount'),
          note: 'Google Play orders count after its fee, once calculated.',
        }),
      },
      {
        id: 'developers',
        node: barList({
          title: 'Top developers by payouts',
          text: 'What each was paid, all time',
          tab: 'payments',
          rows: analytics.topDevelopers.map(({ name, total }) => ({ name, value: total, text: formatRupees(total) })),
        }),
      },
      {
        id: 'orders',
        chart: {
          title: 'Orders by provider',
          text: 'How payments ended on Google Play and Razorpay',
          tab: 'plugins',
          config: () => providerStatusChartConfig(analytics.providerStatus),
        },
      },
      {
        id: 'signIn',
        node: barList({ title: 'Sign-in methods', text: 'How users sign in to their account', tab: 'users', rows: countRows(users.signIn) }),
      },
      {
        id: 'editors',
        node: barList({
          title: 'Supported editors',
          text: 'The code editors that published plugins work with',
          tab: 'plugins',
          rows: countRows(plugins.editors),
        }),
      },
      {
        id: 'payouts',
        node: barList({
          title: 'Payout status',
          text: 'All payouts to developers',
          tab: 'payments',
          rows: ['paid', 'initiated', 'none'].map((status) => ({
            name: { paid: 'Paid', initiated: 'Initiated', none: 'Not started' }[status],
            value: payments[status].count,
            text: payments[status].count.toLocaleString(),
            note: formatRupees(payments[status].amount),
          })),
        }),
      },
      {
        id: 'latestUsers',
        node: feed({
          title: 'Latest users',
          text: 'New accounts and how they signed up',
          tab: 'users',
          empty: 'No users yet',
          rows: recent.users.map(({ id, name, method, createdAt }) => ({ name, href: `/profile/${id}`, text: method, time: since(createdAt) })),
        }),
      },
      {
        id: 'latestOrders',
        node: feed({
          title: 'Latest plugin orders',
          text: 'What was bought, for how much and where',
          tab: 'plugins',
          empty: 'No orders yet',
          rows: recent.orders.map(({ id, name, amount, provider, createdAt }) => ({
            name,
            href: `/plugin/${id}`,
            text: `${formatRupees(amount)} · ${PROVIDERS[provider] || provider}`,
            time: since(createdAt),
          })),
        }),
      },
      {
        id: 'latestReviews',
        node: feed({
          title: 'Latest plugin reviews',
          text: 'What users wrote about plugins',
          tab: 'plugins',
          empty: 'No reviews yet',
          rows: recent.reviews.map(({ id, name, author, comment, vote, createdAt }) => ({
            name,
            href: `/plugin/${id}`,
            icon: VOTES[vote],
            text: `${author}: ${comment}`,
            time: since(createdAt),
          })),
        }),
      },
    ];
  }
}
