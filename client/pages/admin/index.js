import './style.scss';
import './ui.scss';
import './board.scss';
import './mobile.scss';
import Promotions from './promotions';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import DialogBox from 'components/dialogs/dialogBox';
import select from 'components/dialogs/select';
import Input from 'components/input';
import { RecommendationBadge, ReviewActions, ScanDetails } from 'components/pluginSecurity';
import createRefreshButton from 'components/refreshButton';
import Tabs from 'components/tabs';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser } from 'lib/helpers';
import Router from 'lib/Router';
import { since } from 'lib/relativeTime';
import moment from 'moment';
import { getPaymentMethodType, PAYMENT_METHOD_LABELS } from '../../../shared/paymentMethods';
import createAttention from './attention';
import createBoard from './board';
import Card from './card';
import { monthlyAmountsConfig } from './charts';
import Dashboard from './dashboard';
import EarningsHolds from './earningsHolds';
import { emptyState } from './empty';
import listInsights from './listInsights';
import Modes from './modes';
import Plugins from './plugins';
import ProStats from './proStats';
import pullToRefresh from './pullToRefresh';
import AppSettings from './settings';
import Sponsors from './sponsors';
import Traffic from './traffic';
import { Badge, Button, createPagination, Disclosure, Panel } from './ui';
import Users from './users';
import Verification from './verification';

export default async function Admin({ queries = {} }) {
  const loggedInUser = await getLoggedInUser();
  if (!loggedInUser?.isAdmin) {
    return <div className='error'>Access denied</div>;
  }

  // Links and bookmarks from before the tab was renamed.
  const activeTab = queries.tab === 'pro' ? 'subscriptions' : queries.tab || 'dashboard';
  let shownTab = activeTab;
  const lifecycle = new AbortController();
  const cleanup = () => {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    Router.off('navigate', cleanup);
  };
  Router.on('navigate', cleanup);

  const onTabChange = (tabId) => {
    if (tabId !== shownTab) app.scrollTop = 0;
    shownTab = tabId;
    mobileNav.show(tabId);
    showHeading(headings[tabId]);
    const url = new URL(window.location);
    url.searchParams.set('tab', tabId);
    history.replaceState(history.state, '', url);
  };

  const { signal } = lifecycle;
  const attention = createAttention({ getRoot: () => root, signal });
  const tabs = [
    {
      id: 'dashboard',
      group: 'Overview',
      icon: 'dashboard',
      label: 'Dashboard',
      description: 'Activity, revenue and plugin performance',
      content: () => <Dashboard signal={signal} />,
    },
    {
      id: 'traffic',
      group: 'Overview',
      icon: 'earth',
      label: 'Traffic',
      description: 'Requests, bandwidth and server load',
      content: () => <Traffic signal={signal} />,
    },
    {
      id: 'payments',
      group: 'Revenue',
      icon: 'payment',
      label: 'Payments',
      description: 'Developer payouts and their status',
      content: () => <Payments signal={signal} />,
    },
    {
      id: 'holds',
      group: 'Revenue',
      icon: 'warning',
      label: 'Earnings holds',
      description: 'Payouts on hold until they are reviewed',
      content: () => <EarningsHolds signal={signal} onCount={(count) => attention.count('holds', count)} />,
    },
    {
      id: 'subscriptions',
      group: 'Revenue',
      icon: 'star',
      label: 'Subscriptions',
      description: 'From opening the Pro page to buying',
      content: () => <ProStats signal={signal} />,
    },
    {
      id: 'sponsors',
      group: 'Revenue',
      icon: 'favorite',
      label: 'Sponsors',
      description: 'Sponsorships and sponsor listings',
      content: () => <Sponsors signal={signal} />,
    },
    {
      id: 'promotions',
      group: 'Revenue',
      icon: 'bullhorn',
      label: 'Promotions',
      description: 'Shown on the website and in the app',
      content: () => <Promotions signal={signal} />,
    },
    {
      id: 'plugins',
      group: 'Plugins',
      icon: 'extension',
      label: 'Plugins',
      description: 'Review and manage published plugins',
      content: () => <Plugins signal={signal} />,
    },
    {
      id: 'updates',
      group: 'Plugins',
      icon: 'published_with_changes',
      label: 'Plugin updates',
      description: 'Held off the store until approved',
      content: () => <PluginUpdates signal={signal} onCount={(count) => attention.count('updates', count)} />,
    },
    {
      id: 'modes',
      group: 'Plugins',
      icon: 'code-fork',
      label: 'Modes',
      description: 'Plugins recommended for each file type',
      content: () => <Modes signal={signal} />,
    },
    {
      id: 'users',
      group: 'People',
      icon: 'person',
      label: 'Users',
      description: 'Find and manage registered accounts',
      content: () => <Users signal={signal} />,
    },
    {
      id: 'verification',
      group: 'People',
      icon: 'verified',
      label: 'Verification',
      description: 'Developers ranked for the verified badge',
      content: () => <Verification signal={signal} />,
    },
    {
      id: 'email',
      group: 'People',
      icon: 'mail',
      label: 'Email',
      description: 'Send an announcement to a group of users',
      content: () => <EmailUsers />,
    },
    {
      id: 'settings',
      group: 'System',
      icon: 'settings',
      label: 'Settings',
      description: 'Prices, payouts and the state of the server',
      content: () => <AppSettings signal={signal} />,
    },
  ];

  const headings = {};
  const mobileNav = createMobileNav(tabs, activeTab);
  const root = (
    <section id='admin'>
      <Tabs
        className='admin-tabs'
        defaultActive={activeTab}
        onChange={onTabChange}
        // Each tab loads its data when it is first opened.
        tabs={tabs.map(({ description, content, ...tab }) => ({
          ...tab,
          content: () => {
            const panel = content();
            headings[tab.id] = createHeading(tab, panel);
            showHeading(headings[tab.id]);
            return (
              <div className='admin-panel' role='region' aria-labelledby={`admin-${tab.id}-title`}>
                {createIntro(description, panel.help)}
                {panel}
              </div>
            );
          },
        }))}
      />
      {mobileNav.backdrop}
      {mobileNav.bar}
    </section>
  );
  mobileNav.attach(root, signal);
  root.addEventListener('click', openLinkedTab);
  pullToRefresh({ scroller: app, root, getButton: () => headings[shownTab]?.refreshButton, signal });
  attention.load();
  return root;
}

/** Cards and chart titles that open another tab are links, so they also work in a new browser tab. */
function openLinkedTab(event) {
  const link = event.target.closest('[data-open-tab]');
  if (!link) return;
  // The router would load the whole panel again.
  event.stopPropagation();
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
  event.preventDefault();
  this.querySelector(`[data-tab="${link.dataset.openTab}"]`).click();
}

/** Sections within reach of a thumb on small screens. The others are in the menu sheet, which is the tab list itself. */
const SHORTCUTS = [
  ['dashboard', 'Dashboard'],
  ['traffic', 'Traffic'],
  ['payments', 'Payments'],
  ['updates', 'Updates'],
];

function createMobileNav(tabs, activeTab) {
  let root;
  const backdrop = <div className='mobile-nav-backdrop' onclick={() => toggle(false)} />;
  const menu = (
    <button type='button' data-shortcut='menu' aria-expanded='false' onclick={() => toggle(!root.classList.contains('menu-open'))}>
      <span className='icon menu' aria-hidden='true' />
      Menu
    </button>
  );
  const bar = (
    <nav className='mobile-nav' aria-label='Admin sections'>
      {SHORTCUTS.map(([id, label]) => (
        <button type='button' data-shortcut={id} onclick={() => root.querySelector(`[data-tab="${id}"]`)?.click()}>
          <span className={`icon ${tabs.find((tab) => tab.id === id).icon}`} aria-hidden='true' />
          {label}
        </button>
      ))}
      {menu}
    </nav>
  );
  show(activeTab);
  return { backdrop, bar, show, attach };

  function attach(element, signal) {
    root = element;
    root.addEventListener('click', ({ target }) => {
      if (target.closest('.tab-btn')) toggle(false);
    });
    document.addEventListener(
      'keydown',
      ({ key }) => {
        if (key !== 'Escape' || !root.classList.contains('menu-open')) return;
        toggle(false);
        menu.focus();
      },
      { signal },
    );
  }

  function toggle(open) {
    root.classList.toggle('menu-open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (open) root.querySelector('.tab-btn.active')?.focus({ preventScroll: true });
  }

  function show(tabId) {
    const current = SHORTCUTS.some(([id]) => id === tabId) ? tabId : 'menu';
    for (const button of bar.children) {
      if (button.dataset.shortcut === current) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }
}

/** The title and refresh button of a tab, for the title bar. */
function createHeading({ id, label, icon }, { refreshButton }) {
  const title = (
    <div className='admin-tab-heading'>
      <span className={`icon ${icon}`} aria-hidden='true' />
      <h2 id={`admin-${id}-title`}>{label}</h2>
    </div>
  );
  return { title, refreshButton };
}

/** One line about a tab. If there is more to explain, the line opens it. */
function createIntro(description, help) {
  if (!help) return <p className='admin-intro'>{description}</p>;
  return (
    <Disclosure className='admin-intro' summary={description}>
      <div className='admin-help'>{help.map((item) => (typeof item === 'string' ? <p>{item}</p> : item))}</div>
    </Disclosure>
  );
}

function showHeading(heading) {
  if (!heading) return;
  document.getElementById('admin-heading')?.replaceChildren(heading.title);
  document.getElementById('admin-actions')?.replaceChildren(...(heading.refreshButton ? [heading.refreshButton] : []));
}

/** Updates to published plugins that the security scan held for review. */
function PluginUpdates({ onCount, signal }) {
  const board = createBoard({ signal });
  const list = <div className='panel-list' />;
  const root = (
    <div className='admin-plugin-updates'>
      {board.root}
      {list}
    </div>
  );
  const refresh = createRefreshButton({ label: 'Refresh plugin updates', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/plugin/scans/pending', { signal });
      const scans = await res.json();
      if (!res.ok || scans.error) throw new Error(scans.error || `Server error (${res.status})`);
      const oldest = scans.reduce((first, { createdAt }) => (!first || createdAt < first ? createdAt : first), null);
      board.update([
        { id: 'waiting', node: <Card title='Waiting' value={scans.length} icon='published_with_changes' /> },
        { id: 'developers', node: <Card title='Developers' value={new Set(scans.map(({ author }) => author)).size} icon='person' /> },
        { id: 'oldest', node: <Card title='Oldest' value={0} text={oldest ? since(oldest) : '—'} icon='access_time' /> },
      ]);
      list.replaceChildren(...scans.map((scan) => <PendingUpdate scan={scan} />));
      if (!scans.length) {
        list.append(
          emptyState({
            icon: 'extension',
            title: 'No updates are waiting for review',
            text: 'Updates that the security scan holds back appear here with its findings, to approve or reject.',
          }),
        );
      }
      onCount(scans.length);
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      // Never leave an outdated list to review.
      list.replaceChildren();
      board.showError(error.message || 'Failed to load pending updates');
      return false;
    }
  }

  function PendingUpdate({ scan }) {
    return (
      <Panel
        tagName='article'
        title={<a href={`/plugin/${scan.pluginId}/security`}>{scan.pluginName}</a>}
        text={`${scan.pluginId} · by ${scan.author || 'unknown'} · v${scan.previousVersion} → v${scan.version} · ${since(scan.createdAt)}`}
        controls={<RecommendationBadge recommendation={scan.recommendation} />}
      >
        {!!scan.reasons.length && (
          <ul className='scan-reasons'>
            {scan.reasons.map((reason) => (
              <li>{reason}</li>
            ))}
          </ul>
        )}
        <Disclosure summary='Scanner evidence'>
          <ScanDetails scan={scan} />
        </Disclosure>
        <ReviewActions scan={scan} onReviewed={load} />
      </Panel>
    );
  }
}

function EmailUsers() {
  const recipientCount = Reactive(0);
  const sendBtn = <Button variant='primary' label='Send Email' onclick={onSend} />;
  let filter = 'all';
  let subject = '';
  let message = '';

  const fetchCount = async (selectedFilter) => {
    const res = await fetch(`/api/admin/email-recipients-count?filter=${selectedFilter}`);
    const json = await res.json();
    recipientCount.value = json.count;
  };

  fetchCount(filter);

  const onFilterChange = (e) => {
    filter = e.target.value;
    fetchCount(filter);
  };

  async function onSend() {
    if (!subject.trim() || !message.trim()) {
      alert('ERROR', 'Subject and message are required');
      return;
    }
    const confirmation = await confirm('Confirm', `Send email to ${recipientCount.value} recipient(s)?`);
    if (!confirmation) return;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';
    try {
      const res = await fetch('/api/admin/send-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filter, subject, message }),
      });
      const json = await res.json();
      if (json.error) {
        alert('ERROR', json.error);
      } else {
        alert('Success', `Email sent to ${json.sent} user(s)`);
      }
    } catch {
      alert('ERROR', 'Failed to send emails');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send Email';
    }
  }

  return (
    <Panel className='email-form'>
      <div className='form-group'>
        <Input
          type='select'
          label='Recipients'
          options={[
            { value: 'all', label: 'All Users' },
            { value: 'with_plugins', label: 'Users with Plugins' },
            { value: 'with_paid_plugins', label: 'Users with Paid Plugins' },
            { value: 'with_payment', label: 'Users who Received Payment' },
          ]}
          value='all'
          onchange={onFilterChange}
        />
        <small>{recipientCount} recipient(s) will receive this email</small>
      </div>
      <Input
        label='Subject'
        placeholder='Email subject'
        oninput={(e) => {
          subject = e.target.value;
        }}
      />
      <Input
        type='textarea'
        label='Message'
        placeholder='Email message...'
        oninput={(e) => {
          message = e.target.value;
        }}
      />
      {sendBtn}
    </Panel>
  );
}

const PAYMENT_TONES = { paid: 'good', initiated: 'warning' };

function Payments({ signal }) {
  const tblBody = Ref();
  const pagination = createPagination((page) => goTo(page));
  const { currentPage, totalPages } = pagination;
  const limit = 10;
  let abortController;
  let debounceTimer;
  const search = { name: '', email: '' };
  let statusFilter = 'all';

  const paymentMethod = Ref();
  const $paymentDialog = (
    <DialogBox oncancel={(hide) => hide()}>
      <table ref={paymentMethod} className='payment-method' />
    </DialogBox>
  );

  const onSearchInput = (e) => {
    search[e.target.name === 'payment-email' ? 'email' : 'name'] = e.target.value.trim();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => fetchPayments(1), 400);
  };

  const onStatusFilter = (e) => {
    statusFilter = e.target.value;
    fetchPayments(1);
  };

  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(debounceTimer);
      abortController?.abort();
    },
    { once: true },
  );

  async function fetchPayments(page, keepRows = false) {
    if (!tblBody.el || signal.aborted) return false;

    if (abortController) abortController.abort();
    abortController = new AbortController();

    const preserveRows = keepRows && Boolean(tblBody.el.querySelector('.payment-row, .empty-cell'));
    if (!preserveRows) tblBody.el.innerHTML = '<tr><td colspan="6" class="loading-cell">Loading...</td></tr>';

    let url = `/api/admin/payments?page=${page}&limit=${limit}`;
    if (statusFilter !== 'all') {
      url += `&status=${encodeURIComponent(statusFilter)}`;
    }
    if (search.name) url += `&name=${encodeURIComponent(search.name)}`;
    if (search.email) url += `&email=${encodeURIComponent(search.email)}`;

    try {
      const res = await fetch(url, { signal: abortController.signal });

      if (!res.ok) {
        throw new Error(`Server error (${res.status})`);
      }

      const data = await res.json();

      if (data.error) {
        throw new Error(data.error);
      }

      const { payments, pages, total } = data;

      currentPage.value = pages > 0 ? page : 0;
      totalPages.value = pages;

      const start = total === 0 ? 0 : (page - 1) * limit + 1;
      const end = Math.min(page * limit, total);
      pagination.summary.textContent = `Showing ${start}–${end} of ${total} payments`;

      if (!total) {
        tblBody.el.innerHTML = '<tr><td colspan="6" class="empty-cell">No payments found</td></tr>';
        return true;
      }

      tblBody.el.innerHTML = '';
      tblBody.el.append(
        ...payments.map((p) => (
          <tr data-id={p.id} data-pmid={p.payment_method_id} data-amount={p.amount} className={`payment-row ${p.status}`}>
            <td>{p.id}</td>
            <td>{p.user_name}</td>
            <td>{p.user_email}</td>
            <td className='amount-cell'>&#8377; {p.amount.toLocaleString()}</td>
            <td>
              <Badge className='status-badge' text={p.status} tone={PAYMENT_TONES[p.status]} menu={true} data-id={p.id} />
            </td>
            <td>{moment(p.created_at).format('DD-MM-YY')}</td>
          </tr>
        )),
      );
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') return false;
      if (preserveRows) {
        console.error('Failed to refresh payments', err);
        return false;
      }

      currentPage.value = 1;
      totalPages.value = 0;
      pagination.summary.textContent = '';
      tblBody.el.innerHTML = '<tr><td colspan="6" class="error-cell"></td></tr>';
      tblBody.el.querySelector('.error-cell').textContent = err.message || 'Failed to load payments';
      return false;
    }
  }

  const rowClickHandler = async (e) => {
    const badge = e.target.closest('.status-badge');
    if (badge) {
      e.stopPropagation();
      const { id } = badge.dataset;

      try {
        const statusValue = await select('Select Status', ['none', 'paid', 'initiated']);
        if (!statusValue) return;

        const body = new FormData();
        body.append('id', id);
        body.append('status', statusValue);

        const data = await fetch('/api/admin/payment', {
          method: 'PATCH',
          body,
        }).then((res) => res.json());

        if (data.error) {
          throw new Error(data.error);
        }

        fetchPayments(currentPage.value);
        loadInsights();
      } catch (err) {
        alert('ERROR', err.message || err);
      }
      return;
    }

    const row = e.target.closest('tr');
    if (row) {
      showPaymentMethod({
        id: row.dataset.id,
        payment_method_id: row.dataset.pmid,
        amount: row.dataset.amount,
      });
    }
  };

  async function showPaymentMethod({ id, payment_method_id: pmId, amount }) {
    try {
      const prev = tblBody.el?.querySelector('.active-row');
      prev?.classList.remove('active-row');
      const row = tblBody.el?.querySelector(`[data-id='${id}']`);
      row?.classList.add('active-row');

      const data = await fetch(`/api/admin/payment-method/${pmId}`).then((res) => res.json());

      if (data.error) throw new Error(data.error);

      paymentMethod.el.content = (
        <>
          <tr>
            <th>Method</th>
            <td>{PAYMENT_METHOD_LABELS[getPaymentMethodType(data)]}</td>
          </tr>
          {data.bank_account_number && (
            <tr>
              <th>Account</th>
              <td>
                <span>{data.bank_name}</span>
                <br />
                <strong>{data.bank_account_number}</strong>
                <br />
                <span>
                  {data.bank_account_type} ({data.bank_account_holder})
                </span>
                {[
                  ['IFSC', data.bank_ifsc_code],
                  ['SWIFT', data.bank_swift_code],
                  ['Routing', data.bank_routing_code],
                  ['Bank country', data.bank_country],
                  ['Bank address', data.bank_address],
                  ['Holder address', data.bank_account_holder_address],
                ]
                  .filter(([, value]) => value)
                  .map(([label, value]) => (
                    <div>
                      {label}: {value}
                    </div>
                  ))}
              </td>
            </tr>
          )}
          {data.paypal_email && (
            <tr>
              <th>Paypal Email</th>
              <td>{data.paypal_email}</td>
            </tr>
          )}
          {data.wallet_address && (
            <tr>
              <th>Wallet</th>
              <td>
                <span>{data.wallet_type}</span>
                <br />
                <strong>{data.wallet_address}</strong>
              </td>
            </tr>
          )}
          <tr>
            <th>User</th>
            <td>{data.user_name}</td>
          </tr>
          <tr>
            <th>Email</th>
            <td>{data.user_email}</td>
          </tr>
          <tr>
            <th>Amount</th>
            <td>&#8377; {amount}</td>
          </tr>
        </>
      );
      document.body.append($paymentDialog);
    } catch (err) {
      alert('ERROR', err.message || err);
    }
  }

  const goTo = (page) => {
    if (page < 1 || (totalPages.value > 0 && page > totalPages.value)) return;
    if (totalPages.value < 1) return;
    fetchPayments(page);
  };

  const cards = createBoard({ signal });
  const details = createBoard({ signal });
  const loadInsights = listInsights({
    section: 'payments',
    boards: [cards, details],
    signal,
    render: ({ paid, initiated, year, unpaid, developers, monthly }) => {
      cards.update([
        { id: 'paid', node: <Card title='Paid out' value={paid.amount} currency={true} icon='account_balance' note={`${paid.count} payouts`} /> },
        { id: 'year', node: <Card title='Paid this year' value={year} currency={true} icon='payment' /> },
        {
          id: 'unpaid',
          node: (
            <Card title='Not paid out yet' value={unpaid.amount} currency={true} icon='hourglass_empty' note={`${unpaid.developers} developers`} />
          ),
        },
        {
          id: 'initiated',
          node: (
            <Card title='In progress' value={initiated.amount} currency={true} icon='published_with_changes' note={`${initiated.count} payouts`} />
          ),
        },
        { id: 'developers', node: <Card title='Developers paid' value={developers} icon='person' /> },
        {
          id: 'average',
          node: <Card title='Average payout' value={paid.count ? paid.amount / paid.count : 0} currency={true} icon='attach_money' />,
        },
      ]);
      details.update([
        {
          id: 'monthly',
          wide: true,
          chart: {
            title: 'Payouts per month',
            config: () => monthlyAmountsConfig(monthly, [{ key: 'payments', label: 'Paid out', color: '#3987e5' }]),
          },
        },
      ]);
    },
  });

  const root = (
    <div className='admin-payments'>
      {cards.root}
      <div className='table-container'>
        <table className='info card-table payments-table'>
          <thead>
            <tr>
              <th>ID</th>
              <th>
                <Input type='search' name='payment-name' label='User' placeholder='Search by name' autocomplete='off' oninput={onSearchInput} />
              </th>
              <th>
                <Input type='search' name='payment-email' label='Email' placeholder='Search by email' autocomplete='off' oninput={onSearchInput} />
              </th>
              <th>Amount</th>
              <th>
                <Input
                  type='select'
                  name='payment-status'
                  label='Status'
                  options={[
                    { value: 'all', label: 'All' },
                    { value: 'paid', label: 'Paid' },
                    { value: 'initiated', label: 'Initiated' },
                    { value: 'none', label: 'None' },
                  ]}
                  value='all'
                  onchange={onStatusFilter}
                />
              </th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody ref={tblBody} onclick={rowClickHandler} />
        </table>
      </div>
      {pagination.root}
      {details.root}
    </div>
  );
  const refresh = createRefreshButton({
    label: 'Refresh payments',
    onRefresh: async () => (await Promise.all([fetchPayments(Math.max(1, currentPage.value), true), loadInsights()])).every(Boolean),
    signal,
  });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;
}
