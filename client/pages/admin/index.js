import './style.scss';
import './mobile.scss';
import Promotions from './promotions';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import DialogBox from 'components/dialogs/dialogBox';
import select from 'components/dialogs/select';
import Input from 'components/input';
import { Reasons, RecommendationBadge, ReviewActions, ScanDetails } from 'components/pluginSecurity';
import createRefreshButton from 'components/refreshButton';
import SideTabs from 'components/sideTabs';
import { ADMIN_SHORTCUTS, ADMIN_TABS, adminTab } from 'components/sideTabs/menus';
import { Badge, Button, createPagination, Disclosure, Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { monthlyAmountsConfig } from 'components/ui/charts';
import { emptyState } from 'components/ui/empty';
import { BOARDS, skeletonRows } from 'components/ui/skeleton';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser } from 'lib/helpers';
import Router from 'lib/Router';
import { since } from 'lib/relativeTime';
import moment from 'moment';
import { getPaymentMethodType, PAYMENT_METHOD_LABELS } from '../../../shared/paymentMethods';
import createAttention from './attention';
import Backups from './backups';
import Cron from './cron';
import Dashboard from './dashboard';
import EarningsHolds from './earningsHolds';
import Health from './health';
import listInsights from './listInsights';
import Logs from './logs';
import Modes from './modes';
import Plugins from './plugins';
import ProLinks from './proLinks';
import ProStats from './proStats';
import pullToRefresh from './pullToRefresh';
import Revenue from './revenue';
import AppSettings from './settings';
import Sponsors from './sponsors';
import Sync from './sync';
import Traffic from './traffic';
import Users from './users';
import Verification from './verification';

export default async function Admin({ queries = {} }) {
  const loggedInUser = await getLoggedInUser();
  if (!loggedInUser?.isAdmin) {
    return <div className='error'>Access denied</div>;
  }

  const activeTab = adminTab(queries.tab);
  let shownTab = activeTab;
  const lifecycle = new AbortController();
  const cleanup = () => {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    Router.off('navigate', cleanup);
  };
  Router.on('navigate', cleanup);

  const onTabChange = (tabId) => {
    shownTab = tabId;
    showHeading(headings[tabId]);
    const url = new URL(window.location);
    url.searchParams.set('tab', tabId);
    history.replaceState(history.state, '', url);
  };

  const { signal } = lifecycle;
  const attention = createAttention({ getRoot: () => root, signal });
  const tabs = [
    {
      ...ADMIN_TABS.dashboard,
      description: 'Activity, revenue and plugin performance',
      content: () => <Dashboard signal={signal} />,
    },
    {
      ...ADMIN_TABS.traffic,
      description: 'Requests, bandwidth and server load',
      content: () => <Traffic signal={signal} />,
    },
    {
      ...ADMIN_TABS.revenue,
      description: 'What Acode earns, and what is left as profit',
      content: () => <Revenue signal={signal} />,
    },
    {
      ...ADMIN_TABS.payments,
      description: 'Developer payouts and their status',
      content: () => <Payments signal={signal} />,
    },
    {
      ...ADMIN_TABS.holds,
      description: 'Payouts on hold until they are reviewed',
      content: () => <EarningsHolds signal={signal} onCount={(count) => attention.count('holds', count)} />,
    },
    {
      ...ADMIN_TABS.subscriptions,
      description: 'Accounts with Pro, and how people get to buying it',
      content: () => <ProStats signal={signal} />,
    },
    {
      ...ADMIN_TABS.proLinks,
      description: 'Store purchases to add to an account',
      content: () => <ProLinks signal={signal} onCount={(count) => attention.count('proLinks', count)} />,
    },
    {
      ...ADMIN_TABS.sponsors,
      description: 'Sponsorships and sponsor listings',
      content: () => <Sponsors signal={signal} />,
    },
    {
      ...ADMIN_TABS.promotions,
      description: 'Shown on the website and in the app',
      content: () => <Promotions signal={signal} />,
    },
    {
      ...ADMIN_TABS.plugins,
      description: 'Review and manage published plugins',
      content: () => <Plugins signal={signal} />,
    },
    {
      ...ADMIN_TABS.updates,
      description: 'Held off the store until approved',
      content: () => <PluginUpdates signal={signal} onCount={(count) => attention.count('updates', count)} />,
    },
    {
      ...ADMIN_TABS.modes,
      description: 'Plugins recommended for each file type',
      content: () => <Modes signal={signal} />,
    },
    {
      ...ADMIN_TABS.users,
      description: 'Find and manage registered accounts',
      content: () => <Users signal={signal} />,
    },
    {
      ...ADMIN_TABS.verification,
      description: 'Developers ranked for the verified badge',
      content: () => <Verification signal={signal} />,
    },
    {
      ...ADMIN_TABS.email,
      description: 'Send an announcement to a group of users',
      content: () => <EmailUsers />,
    },
    {
      ...ADMIN_TABS.sync,
      description: 'Who syncs their settings, what is stored and what fails',
      content: () => <Sync signal={signal} />,
    },
    {
      ...ADMIN_TABS.health,
      description: 'Whether the server, its databases and its jobs are well',
      content: () => <Health signal={signal} />,
    },
    {
      ...ADMIN_TABS.cron,
      description: 'Scheduled jobs, when they ran and what failed',
      content: () => <Cron signal={signal} />,
    },
    {
      ...ADMIN_TABS.backups,
      description: 'Copies of the database, and the daily test that restores one',
      content: () => <Backups signal={signal} />,
    },
    {
      ...ADMIN_TABS.logs,
      description: 'What the server printed, without SSH',
      content: () => <Logs signal={signal} />,
    },
    {
      ...ADMIN_TABS.settings,
      description: 'Prices and payouts',
      content: () => <AppSettings signal={signal} />,
    },
  ];

  const headings = {};
  const root = (
    <section id='admin'>
      <SideTabs
        label='Admin sections'
        shortcuts={ADMIN_SHORTCUTS}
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
    </section>
  );
  pullToRefresh({ scroller: document.scrollingElement, root, getButton: () => headings[shownTab]?.refreshButton, signal });
  attention.load();
  return root;
}

/** The title and refresh button of a tab, for the title bar. */
function createHeading({ id, label, heading = label }, { refreshButton }) {
  const title = (
    <div className='admin-tab-heading'>
      <h2 id={`admin-${id}-title`}>{heading}</h2>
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
  const board = createBoard({ signal, skeleton: BOARDS.updates });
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
        <Reasons reasons={scan.reasons} />
        <Disclosure summary='Scanner evidence'>
          <ScanDetails scan={scan} />
        </Disclosure>
        <ReviewActions scan={scan} onReviewed={load} />
      </Panel>
    );
  }
}

function EmailUsers() {
  const recipients = Reactive('Counting the recipients');
  /** Null while it isn't known, so that nobody confirms the number of another group. */
  let count = null;
  let sending = false;
  const sendBtn = <Button variant='primary' label='Send Email' onclick={onSend} disabled={true} />;
  let filter = 'all';
  let subject = '';
  let message = '';

  const retry = <Button label='Try again' small={true} hidden={true} onclick={() => fetchCount(filter)} />;
  const updateButton = () => {
    sendBtn.disabled = sending || count === null;
  };

  const fetchCount = async (selectedFilter) => {
    count = null;
    retry.hidden = true;
    recipients.value = 'Counting the recipients';
    updateButton();
    try {
      const res = await fetch(`/api/admin/email-recipients-count?filter=${selectedFilter}`);
      const json = await res.json();
      if (selectedFilter !== filter) return;
      if (!res.ok || !Number.isInteger(json.count)) throw new Error(json.error || `Server error (${res.status})`);
      count = json.count;
      recipients.value = `${count.toLocaleString()} ${count === 1 ? 'person' : 'people'} will receive this email`;
    } catch (error) {
      if (selectedFilter !== filter) return;
      console.error('Failed to count the recipients', error);
      recipients.value = 'Could not count the recipients.';
      retry.hidden = false;
    }
    updateButton();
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
    const confirmation = await confirm('Confirm', `Send this email to ${count.toLocaleString()} ${count === 1 ? 'person' : 'people'}?`);
    if (!confirmation) return;
    sending = true;
    updateButton();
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
        alert(json.failed ? 'Not sent to everyone' : 'Success', `Sent: ${json.sent}.${json.failed ? ` Failed: ${json.failed}.` : ''}`);
      }
    } catch {
      alert('ERROR', 'Failed to send emails');
    } finally {
      sending = false;
      updateButton();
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
            { value: 'with_payment', label: 'Developers who were paid' },
          ]}
          value='all'
          onchange={onFilterChange}
        />
        <small>{recipients}</small>
        {retry}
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
      <p className='panel-note'>Lines are kept as you type them. A message with HTML tags is sent as HTML.</p>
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
  let shownQuery;
  /** The rows are from before a change, or of another search. Until others are shown, so also if a refresh replaces the reload. */
  let outdated = false;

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

  /**
   * @param {number} page
   * @param {boolean} [keepRows] Keeps the rows if it fails. Not after a change, because they would show the state before it
   * @param {string} [message] Shown below the kept rows
   */
  async function fetchPayments(page, keepRows = false, message) {
    if (!tblBody.el || signal.aborted) return false;

    if (abortController) abortController.abort();
    abortController = new AbortController();

    const hasRows = Boolean(tblBody.el.querySelector('.payment-row, .empty-cell'));
    if (!hasRows) tblBody.el.replaceChildren(...skeletonRows({ columns: 6 }));

    let query = '';
    if (statusFilter !== 'all') query += `&status=${encodeURIComponent(statusFilter)}`;
    if (search.name) query += `&name=${encodeURIComponent(search.name)}`;
    if (search.email) query += `&email=${encodeURIComponent(search.email)}`;
    if (!keepRows || query !== shownQuery) outdated = true;
    pagination.start(page, query);

    try {
      const res = await fetch(`/api/admin/payments?page=${page}&limit=${limit}${query}`, { signal: abortController.signal });

      if (!res.ok) {
        throw new Error(`Server error (${res.status})`);
      }

      const data = await res.json();

      if (data.error) {
        throw new Error(data.error);
      }

      const { payments, pages, total } = data;
      // The last row of the last page is gone.
      if (pages > 0 && page > pages) return fetchPayments(pages, keepRows, message);

      currentPage.value = pages > 0 ? page : 0;
      totalPages.value = pages;
      shownQuery = query;
      outdated = false;

      const start = total === 0 ? 0 : (page - 1) * limit + 1;
      const end = Math.min(page * limit, total);
      pagination.summary.textContent = `Showing ${start}–${end} of ${total} payouts`;

      if (!total) {
        pagination.show(() => {
          tblBody.el.innerHTML = '<tr><td colspan="6" class="empty-cell">No payouts found</td></tr>';
        });
        return true;
      }

      const rows = payments.map((p) => (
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
      ));
      pagination.show(() => tblBody.el.replaceChildren(...rows));
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') return false;
      if (hasRows && !outdated) {
        console.error('Failed to load payouts', err);
        pagination.fail(message);
        return false;
      }

      currentPage.value = 1;
      totalPages.value = 0;
      pagination.summary.textContent = '';
      pagination.show(() => {
        tblBody.el.innerHTML = '<tr><td colspan="6" class="error-cell"></td></tr>';
        tblBody.el.querySelector('.error-cell').textContent = err.message || 'Failed to load payouts';
      });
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

    const row = e.target.closest('tr.payment-row');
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
    fetchPayments(page, true, 'Failed to load payouts. Try again.');
  };

  const cards = createBoard({ signal, skeleton: BOARDS.payments });
  const details = createBoard({ signal, skeleton: { charts: 1 } });
  const loadInsights = listInsights({
    section: 'payments',
    boards: [cards, details],
    signal,
    render: ({ paid, initiated, none, year, unpaid, developers, monthly }) => {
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
        {
          id: 'none',
          node: <Card title='Not sent' value={none.amount} currency={true} icon='warning' note={`${none.count} payouts`} />,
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
    label: 'Refresh payouts',
    onRefresh: async () => (await Promise.all([fetchPayments(Math.max(1, currentPage.value), true), loadInsights()])).every(Boolean),
    signal,
  });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;
}
