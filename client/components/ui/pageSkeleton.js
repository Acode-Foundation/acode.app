import SideTabs from 'components/sideTabs';
import { ADMIN_SHORTCUTS, ADMIN_TABS, adminTab, knownProfileTabs, PLUGIN_TABS } from 'components/sideTabs/menus';
import masonry from './masonry';
import { BOARDS, loadingText, skeletonItems, skeletonLine, skeletonPlugins, skeletonText } from './skeleton';

/**
 * What a page looks like while its code and data load. Titles are the real ones, and everything else has the place and the
 * least size of the real thing, measured on wide screens and on phones: a size is `[wide, phone]`, or one for both. Measure
 * again after changing the layout of a page.
 */

/** The titles that never change, as in the page itself (tested). */
export const TITLES = {
  plugins: ['Plugins', 'Add languages, themes and tools to Acode.'],
  sponsors: ['Our sponsors', 'These people and companies support Acode.'],
  becomeSponsor: ['Become a sponsor', 'Help keep Acode free and open source for everyone.'],
  FAQs: ['How can we help?', 'Quick answers about the editor, terminal, plugins and publishing.'],
  privacyPolicy: ['Privacy Policy'],
  termsOfService: ['Terms of Service'],
  refundPolicy: ['Refund Policy'],
  deleteAccount: ['Delete your account'],
  earnings: ['Earnings', 'What your plugins earned, and what was paid out.'],
  orders: ['My orders', 'Your purchase history and pending orders.'],
  apiKeys: ['API keys', 'Let scripts and automation use your account with only the permissions you grant.'],
  contactUs: ['Contact us', "Have a question, issue, or refund request? We're here to help."],
  aboutUs: ['About us', 'The code editor built for mobile developers.'],
  addPaymentMethod: ['Add payment method'],
  updatePluginEditor: ['Update editor support', 'Choose which editors your plugin works with.'],
  linkPro: ['Link Acode Pro', 'Add Pro from the App Store or Google Play to your Acode account.'],
  login: ['Sign in to Acode', 'Manage your plugins, purchases, and earnings.'],
};

/** The first match decides. */
const LAYOUTS = [
  [/^\/admin\/?$/, adminPage],
  [/^\/plugin\//, pluginPage],
  [/^\/plugins\/?$/, () => wide(head('plugins'), block([42, 142]), at([24, 24], skeletonPlugins(9)))],
  [
    /^\/sponsors\/?$/,
    () =>
      wide(
        head('sponsors'),
        line('120px', 21),
        at(14, grid(2, [4, 1], [200, 173])),
        at(36, line('120px', 21)),
        at(14, grid(4, [5, 2], [73, 73])),
        at(36, block([196, 366])),
      ),
  ],
  [/^\/become-sponsor\/?$/, () => wide(head('becomeSponsor'), line('174px', 21), at(12, grid(6, [6, 2], 69)), at(20, grid(2, [2, 1], [407, 395])))],
  [
    /^\/faqs\/?$/,
    () =>
      narrow(
        head('FAQs'),
        block([42, 94]),
        at(28, block(46)),
        at(40, line('30%', 45)),
        ...repeat(10, (index) => at(8, line(`${30 + ((index * 17) % 35)}%`, 52))),
      ),
  ],
  [/^\/policy\/?$/, () => policy('privacyPolicy')],
  [/^\/terms\/?$/, () => policy('termsOfService')],
  [/^\/refund\/?$/, () => policy('refundPolicy')],
  [/^\/delete-account\/?$/, () => policy('deleteAccount')],
  [/^\/about\/?$/, () => narrow(head('aboutUs'), ...texts([177, 293], [149, 206], [600, 1000]))],
  [
    /^\/contact\/?$/,
    () => narrow(head('contactUs'), block([129, 142]), at(61, line('90px', 15)), at(10, line('180px', 27)), at(20, grid(5, [2, 1], 58))),
  ],
  [/^\/earnings\/?$/, () => wide(head('earnings'), grid(2, [2, 1], [181, 170]), at([16, 11], block([174, 161])))],
  [/^\/orders\/?$/, () => wide(head('orders'), ...repeat(3, (index) => at(index && 16, block([140, 160]))))],
  [
    /^\/api-keys\/?$/,
    () => {
      const title = head('apiKeys');
      const action = block(44);
      action.classList.add('page-head-actions');
      title.append(action);
      return narrow(title, at(16, block([247, 239])), at(16, block([66, 58])));
    },
  ],
  [
    /^\/publish(\/|$)/,
    () =>
      narrow(
        head(['Publish plugin', 'Upload the zip file of your plugin.']),
        at(10, block(122)),
        at(20, block(106)),
        at(20, block(42)),
        at(20, block(489)),
      ),
  ],
  [
    /^\/add-payment-method(\/|$)/,
    () => narrow(head('addPaymentMethod'), at([57, 81], block([175, 253])), at(20, block([266, 444])), at(20, block([100, 153]))),
  ],
  [/^\/update-plugin-editor\//, () => narrow(head('updatePluginEditor'), block([139, 239]), block([137, 240]), at(30, block([272, 325])))],
  [/^\/login\/?$/, () => form(420, [48, 48], [619, 641], 5, TITLES.login)],
  [/^\/register\/?$/, () => form(460, [48, 24], [820, 830], 7, ['Create your account', 'Publish plugins, track earnings, and manage purchases.'])],
  [/^\/change-password\/?$/, () => form(420, [48, 48], [411, 456], 3)],
  [
    /^\/(profile|user)\/edit/,
    () => {
      const page = form(560, [40, 24], [738, 748], 7, ['Edit profile', 'Your name, email, and the links shown on your public profile.']);
      page.append(at([20, 16], block([413, 399])));
      return page;
    },
  ],
  [/^\/link-pro\/?$/, () => form(560, [48, 24], [623, 671], 3, TITLES.linkPro)],
  [/^\/transfer-plugin(\/|$)/, () => form(560, [48, 24], [932, 1008], 6)],
  [/^\/(profile|user)\/?$/, ownProfile],
  // Most visitors see no tabs on the profile of someone else.
  [/^\/(profile|user)\//, () => page('profile', profile([140, 96]), at([24, 16], skeletonPlugins(6)))],
  [/^\/pro\/?$/, pro],
  [/^\/$/, home],
  [/./, () => narrow(at(0, line('60%', 36)), ...texts([180, 240], [180, 240]))],
];

/**
 * @param {string} path
 * @param {HTMLElement} [detail] What the server already sent of a plugin: its icon, name and description
 */
export default function pageSkeleton(path, detail) {
  const [, create] = LAYOUTS.find(([pattern]) => pattern.test(path)) || LAYOUTS.at(-1);
  return create(path, detail);
}

/** The tabs of the admin panel that start with a plain text. */
const TEXTS = ['payments', 'holds', 'plugins', 'updates', 'users', 'email', 'settings'];

/** The three settings of the Settings tab, which has nothing else. */
const SETTINGS = [303, 493];

// ── Pages ─────────────────────────────────────────────────────

function adminPage() {
  const active = adminTab(query('tab'));
  return sidePage({
    label: 'Admin sections',
    tabs: Object.values(ADMIN_TABS),
    shortcuts: ADMIN_SHORTCUTS,
    active,
    content: [
      line('min(100%, 300px)', 21),
      // Some tabs have a line of text, and others one that opens.
      at(TEXTS.includes(active) ? [0, 6] : [7, 5], BOARDS[active] ? board(BOARDS[active]) : block(active === 'settings' ? SETTINGS : [362, 358])),
      // The list of the tab, or the settings.
      ...(['dashboard', 'revenue', 'subscriptions', 'health', 'backups', 'sync', 'settings'].includes(active) ? [] : [block([556, 700])]),
    ],
  });
}

function pluginPage(path, detail) {
  const section = path.split('/')[3];
  const head =
    detail ||
    block([158, 179], group('skeleton-plugin', picture(), group('', text('Name of the plugin', 'skeleton-title'), text('Updated 4 months ago'))));
  return sidePage({
    label: 'Plugin sections',
    // Only owners and admins have the others, so they are left out until that is known, unless the address has one.
    tabs: Object.values(PLUGIN_TABS).filter(({ id, group: name }) => name === 'Plugin' || id === section),
    active: section,
    content: [
      head,
      ...(section === 'comments' || section === 'security'
        ? [[188, 184], 107, [254, 341]].map((height) => block(height))
        : [line('36%', 24), ...repeat(8, (index) => at(4, line(`${100 - ((index * 13) % 40)}%`)))]),
    ],
  });
}

function ownProfile() {
  const tabs = knownProfileTabs();
  const active = tabs.some(({ id }) => id === query('tab')) ? query('tab') : tabs[0].id;
  return sidePage({ label: 'Profile sections', tabs, active, content: [profile([140, 148]), profileContent(active)] });
}

function profileContent(tab) {
  if (tab === 'dashboard') return board(BOARDS.profile);
  if (tab === 'plugins') return block([760, 1200]);
  return skeletonPlugins(6);
}

function policy(title) {
  const lines = (count) => repeat(count, (index) => at(17, line(`${100 - ((index * 9) % 25)}%`)));
  const copy = group('', line('30%', 27), ...lines(4), at(48, line('35%', 27)), ...lines(9), at(48, line('28%', 27)), ...lines(6));
  const menu = group('', ...repeat(8, (index) => at(24, line(`${90 - ((index * 17) % 40)}%`))));
  return wide(head(title), block(44), at([36, 97], group('skeleton-article', copy, menu)));
}

function pro() {
  return page(
    'pro',
    group('', center(line('180px', 41)), at(20, block(106)), at(24, block(274))),
    group('', block(258), at(20, block(134)), at(20, block(39)), at(20, center(line('min(320px, 100%)', 32)))),
  );
}

function home() {
  const title = line('min(560px, 100%)', [82, 42]);
  title.style.setProperty('--bar', '56px');
  return page(
    'home',
    center(title),
    at(22, center(line('min(576px, 100%)', [60, 51]))),
    at(36, center(line('min(218px, 100%)', 50))),
    at([84, 84], block([630, 192])),
  );
}

/** Fields in a card: a form in the middle of the page. */
function form(width, top, height, fields, title) {
  const heading = group('card-head', ...(title ? titleOf(title) : [line('60%', 24), at(10, line('80%'))]));
  const root = page('form', block(height, heading, ...repeat(fields, (index) => at(index ? 28 : 18, block(42)))));
  root.style.setProperty('--width', `${width}px`);
  // The smallest forms are a little narrower than the page on phones.
  if (width === 420) root.style.setProperty('--inset', '36px');
  return at(top, root);
}

const wide = (...content) => page('tiles', ...content);
const narrow = (...content) => page('list', ...content);

function page(kind, ...children) {
  const root = group(`page-skeleton page-skeleton--${kind} ui`, ...children);
  if (!root.querySelector('[role="status"]')) root.prepend(loadingText());
  return root;
}

/** A page with `SideTabs`: its menu is there at once, at the place it will have. */
function sidePage({ label, tabs, shortcuts, active, content }) {
  // `main > section` gives it the frame of the page.
  const root = document.createElement('section');
  root.className = 'page-skeleton page-skeleton--side ui';
  root.append(loadingText(), SideTabs({ label, tabs, shortcuts, defaultActive: active, header: content, loading: true }));
  return root;
}

// ── Parts ─────────────────────────────────────────────────────

const line = (width, height) => {
  const node = skeletonLine(width);
  if (height) size(node, '--h', height);
  return node;
};
const text = skeletonText;
const query = (name) => new URLSearchParams(window.location.search).get(name);
const repeat = (count, create) => Array.from({ length: count }, (_, index) => create(index));
const picture = () => group('skeleton-picture');
const center = (node) => group('skeleton-center', node);
const profile = (height) =>
  block(height, group('skeleton-plugin', picture(), group('', text('Name of the person', 'skeleton-title'), text('example.com'))));

function titleOf([title, description]) {
  const heading = document.createElement('h1');
  heading.textContent = title;
  if (!description) return [heading];
  const paragraph = document.createElement('p');
  paragraph.textContent = description;
  return [heading, paragraph];
}

function head(title) {
  return group('page-head', ...titleOf(Array.isArray(title) ? title : TITLES[title]));
}

/** A surface with at least this height. */
function block(height, ...children) {
  return size(group('skeleton-block', ...children), '--h', height);
}

function grid(count, columns, height) {
  return size(group('skeleton-grid', ...repeat(count, () => block(height))), '--columns', columns, '');
}

/** Sections with a heading, on a page with texts. */
function texts(...heights) {
  return heights.map((height) =>
    size(
      group('skeleton-section', line('90px', 15), at(10, line('200px', 27)), ...repeat(3, (index) => at(16, line(`${96 - index * 14}%`)))),
      '--h',
      height,
    ),
  );
}

function board(shapes) {
  const root = group('board', ...skeletonItems(shapes));
  // Its observers end with it, because nothing else refers to them.
  masonry(root, new AbortController().signal);
  return root;
}

/** The space above a part. */
function at(space, node) {
  return size(node, '--top', space);
}

function size(node, name, value, unit = 'px') {
  const [large, small] = [value].flat();
  node.style.setProperty(name, `${large}${unit}`);
  node.style.setProperty(`${name}-phone`, `${small ?? large}${unit}`);
  return node;
}

function group(className, ...children) {
  const node = document.createElement('div');
  node.className = className;
  node.append(...children);
  return node;
}
