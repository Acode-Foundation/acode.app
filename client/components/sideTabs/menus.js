/**
 * The tabs of every page with `SideTabs`, without their content. They are the same for everyone or known early, so
 * `pageSkeleton` shows the menu while the page itself still loads. Pages add the content to them.
 */

export const PLUGIN_TABS = {
  description: { id: 'description', group: 'Plugin', label: 'Description', icon: 'info' },
  changelogs: { id: 'changelogs', group: 'Plugin', label: 'Changelogs', icon: 'published_with_changes' },
  comments: { id: 'comments', group: 'Plugin', label: 'Reviews', icon: 'chat_bubble' },
  orders: { id: 'orders', group: 'Manage', label: 'Orders', icon: 'shopping_cart' },
  security: { id: 'security', group: 'Manage', label: 'Security', icon: 'verified' },
};

export const PROFILE_TABS = {
  dashboard: { id: 'dashboard', group: 'Profile', label: 'Dashboard', icon: 'dashboard' },
  plugins: { id: 'plugins', group: 'Profile', label: 'My plugins', icon: 'extension' },
  owned: { id: 'owned', group: 'Profile', label: 'Owned', icon: 'shopping_bag' },
};

export const ADMIN_TABS = {
  dashboard: { id: 'dashboard', group: 'Overview', icon: 'dashboard', label: 'Dashboard' },
  traffic: { id: 'traffic', group: 'Overview', icon: 'earth', label: 'Traffic' },
  revenue: { id: 'revenue', group: 'Revenue', icon: 'trending_up', label: 'Overview', heading: 'Revenue' },
  payments: { id: 'payments', group: 'Revenue', icon: 'payment', label: 'Payouts' },
  holds: { id: 'holds', group: 'Revenue', icon: 'warning', label: 'Earnings holds' },
  subscriptions: { id: 'subscriptions', group: 'Revenue', icon: 'star', label: 'Pro users' },
  proLinks: { id: 'proLinks', group: 'Revenue', icon: 'link', label: 'Pro requests' },
  sponsors: { id: 'sponsors', group: 'Revenue', icon: 'favorite', label: 'Sponsors' },
  promotions: { id: 'promotions', group: 'Revenue', icon: 'bullhorn', label: 'Promotions' },
  plugins: { id: 'plugins', group: 'Plugins', icon: 'extension', label: 'Plugins' },
  updates: { id: 'updates', group: 'Plugins', icon: 'published_with_changes', label: 'Plugin updates' },
  modes: { id: 'modes', group: 'Plugins', icon: 'code-fork', label: 'Modes' },
  users: { id: 'users', group: 'People', icon: 'person', label: 'Users' },
  verification: { id: 'verification', group: 'People', icon: 'verified', label: 'Verification' },
  email: { id: 'email', group: 'People', icon: 'mail', label: 'Email' },
  sync: { id: 'sync', group: 'People', icon: 'sync', label: 'App sync' },
  health: { id: 'health', group: 'System', icon: 'check_circle', label: 'Health', heading: 'Server health' },
  cron: { id: 'cron', group: 'System', icon: 'access_time', label: 'Cron jobs' },
  backups: { id: 'backups', group: 'System', icon: 'save', label: 'Backups' },
  logs: { id: 'logs', group: 'System', icon: 'terminal', label: 'Logs' },
  settings: { id: 'settings', group: 'System', icon: 'settings', label: 'Settings' },
};

/** Sections within reach of a thumb on small screens. The others are in the menu, see `SideTabs`. */
export const ADMIN_SHORTCUTS = [
  ['dashboard', 'Dashboard'],
  ['traffic', 'Traffic'],
  ['revenue', 'Revenue'],
  ['updates', 'Updates'],
];

/** The tab of an admin address. Links and bookmarks from before the tab was renamed still work. */
export const adminTab = (tab) => (tab === 'pro' ? 'subscriptions' : tab || 'dashboard');

const PROFILE_KEY = 'profile-tabs';

/** The tabs of the own profile depend on what the person has done, so they are kept for the next time it loads. */
export function rememberProfileTabs(tabs) {
  try {
    sessionStorage.setItem(PROFILE_KEY, tabs.join());
  } catch {
    /* The usual ones are shown then. */
  }
}

export function knownProfileTabs() {
  let ids = '';
  try {
    ids = sessionStorage.getItem(PROFILE_KEY) || '';
  } catch {
    /* As above. */
  }
  const tabs = ids.split(',').flatMap((id) => PROFILE_TABS[id] || []);
  return tabs.length ? tabs : Object.values(PROFILE_TABS);
}
