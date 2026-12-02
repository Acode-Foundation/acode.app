import './style.scss';
import Promotions from './promotions';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import DialogBox from 'components/dialogs/dialogBox';
import select from 'components/dialogs/select';
import Chart from 'chart.js/auto';
import Input from 'components/input';
import { RecommendationBadge, ReviewActions, ScanDetails } from 'components/pluginSecurity';
import createRefreshButton from 'components/refreshButton';
import Tabs from 'components/tabs';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { createChartSafely, drawBarValueLabels, drawDoughnutPercentLabels } from 'lib/dashboardCharts';
import { convertInrToUsd, formatCompactNumber, formatCompactUsd, formatExactNumber, formatExactUsd } from 'lib/formatNumber';
import { downloadFile, getLoggedInUser } from 'lib/helpers';
import Router from 'lib/Router';
import { since } from 'lib/relativeTime';
import moment from 'moment';
import { getPaymentMethodType, PAYMENT_METHOD_LABELS } from '../../../shared/paymentMethods';
import EarningsHolds from './earningsHolds';
import Verification from './verification';

export default async function Admin({ queries = {} }) {
  const usersList = Ref();
  const loggedInUser = await getLoggedInUser();
  if (!loggedInUser?.isAdmin) {
    return <div className='error'>Access denied</div>;
  }

  const activeTab = queries.tab || 'dashboard';
  const lifecycle = new AbortController();
  const cleanup = () => {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    Router.off('navigate', cleanup);
  };
  Router.on('navigate', cleanup);

  const onTabChange = (tabId) => {
    const url = new URL(window.location);
    url.searchParams.set('tab', tabId);
    history.replaceState(history.state, '', url);
  };

  return (
    <section ref={usersList} id='admin'>
      <h1>Admin Panel</h1>
      <Tabs
        className='admin-tabs'
        defaultActive={activeTab}
        onChange={onTabChange}
        tabs={[
          {
            id: 'dashboard',
            icon: 'dashboard',
            description: 'Review activity, revenue, and plugin performance.',
            label: 'Dashboard',
            content: <Dashboard signal={lifecycle.signal} />,
          },
          {
            id: 'settings',
            icon: 'settings',
            description: 'Manage Acode Pro pricing and the minimum developer payout.',
            label: 'Settings',
            content: <AppSettings />,
          },
          {
            id: 'users',
            icon: 'person',
            description: 'Find and manage registered accounts.',
            label: 'Users',
            content: <Users signal={lifecycle.signal} />,
          },
          {
            id: 'verification',
            icon: 'verified',
            description: 'Developers ranked for the verified badge, with the reasons behind each score.',
            label: 'Verification',
            content: <Verification signal={lifecycle.signal} />,
          },
          { id: 'email', icon: 'mail', description: 'Send an announcement to a selected group of users.', label: 'Email', content: <EmailUsers /> },
          {
            id: 'payments',
            icon: 'payment',
            description: 'Review developer payouts and update payment statuses.',
            label: 'Payments',
            content: <Payments />,
          },
          {
            id: 'holds',
            icon: 'warning',
            description: 'Developers whose payouts are on hold until their earnings are reviewed.',
            label: 'Earnings holds',
            content: <EarningsHolds signal={lifecycle.signal} />,
          },
          {
            id: 'promotions',
            icon: 'bullhorn',
            label: 'Promotions',
            content: <Promotions signal={lifecycle.signal} />,
          },
          {
            id: 'sponsors',
            icon: 'favorite',
            description: 'Review sponsorships and manage sponsor listings.',
            label: 'Sponsors',
            content: <Sponsors signal={lifecycle.signal} />,
          },
          {
            id: 'plugins',
            icon: 'extension',
            description: 'Review and manage published plugins.',
            label: 'Plugins',
            content: <Plugins signal={lifecycle.signal} />,
          },
          {
            id: 'updates',
            icon: 'published_with_changes',
            description: 'Review submitted plugin updates.',
            label: 'Plugin updates',
            content: <PluginUpdates />,
          },
          {
            id: 'modes',
            icon: 'code-fork',
            description: 'Manage plugin recommendations for each language mode.',
            label: 'Modes',
            content: <Modes />,
          },
        ].map(({ description, content, ...tab }) => ({
          ...tab,
          content: (
            <div className='admin-panel' role='region' aria-labelledby={`admin-${tab.id}-title`}>
              <div className='admin-panel-heading'>
                <div className='admin-panel-title'>
                  <h2 id={`admin-${tab.id}-title`}>{tab.label}</h2>
                  {content.refreshButton}
                </div>
                {description && <p>{description}</p>}
              </div>
              {content}
            </div>
          ),
        }))}
      />
    </section>
  );
}

function Sponsors({ signal }) {
  const currentPage = Reactive(1);
  const totalPages = Reactive(0);
  const limit = 10;
  const ref = Ref();
  let requestController;
  signal.addEventListener('abort', () => requestController?.abort(), { once: true });

  const root = (
    <div className='sponsors'>
      <div className='table-container'>
        <table className='info'>
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Tier</th>
              <th>Email</th>
              <th>Status</th>
              <th>Reason</th>
              <th>Created</th>
              <th>Delete</th>
            </tr>
          </thead>
          <tbody on:click={sponsorClickHandler} ref={ref} />
        </table>
      </div>
      <div className='pagination'>
        <button type='button' onclick={() => goTo(currentPage.value - 1)} title='previous page' className='icon navigate_before' /> {currentPage}/
        {totalPages} <button type='button' onclick={() => goTo(currentPage.value + 1)} title='next page' className='icon navigate_next' />
      </div>
    </div>
  );

  const refresh = createRefreshButton({ label: 'Refresh sponsors', onRefresh: () => goTo(currentPage.value), signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function goTo(page) {
    if (signal.aborted) return false;
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    if (page < 1) {
      page = 1;
    } else if (totalPages.value > 0 && page > totalPages.value) {
      page = totalPages.value;
    }

    try {
      const res = await fetch(`/api/admin/sponsors?page=${page}&limit=${limit}`, { signal: requestSignal });
      if (!res.ok) throw new Error('Failed to load sponsors');
      const { sponsors, pages } = await res.json();
      if (requestSignal.aborted) return false;
      if (!Array.isArray(sponsors)) throw new Error('Invalid sponsor response');
      const pageCount = pages || 0;
      if (pageCount > 0 && page > pageCount) return goTo(pageCount);
      totalPages.value = pageCount;

      if (pageCount === 0) {
        currentPage.value = 0;
        ref.innerHTML = '';
        return true;
      }

      currentPage.value = page;
      ref.innerHTML = '';
      ref.append(
        ...sponsors.map((s) => {
          const expired = s.status === 0 && s.expires_at && new Date(s.expires_at) < new Date();
          let statusLabel = 'Pending';
          if (expired) {
            statusLabel = 'Expired';
          } else if (s.status === 0 && s.expires_at) {
            statusLabel = 'Active';
          } else if (s.status === 1) {
            statusLabel = 'Canceled';
          }
          const statusClass = expired ? 'status-expired' : '';
          return (
            <tr id={`sponsor-${s.id}`}>
              <td>{s.id}</td>
              <td>{s.name}</td>
              <td>{s.tier}</td>
              <td>{s.email}</td>
              <td className={statusClass}>{statusLabel}</td>
              <td>{s.reason === 'APPLE_REFUND_OR_REVOCATION' ? 'Refunded or revoked by Apple' : s.reason || '—'}</td>
              <td>{moment(s.created_at).format('DD-MM-YY')}</td>
              <td style={{ textAlign: 'center' }}>
                <span data-action='delete' data-sponsor-id={s.id} className='icon delete' />
              </td>
            </tr>
          );
        }),
      );
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      ref.el.querySelector('[data-load-error]')?.remove();
      ref.append(
        <tr data-load-error>
          <td colSpan='8' role='alert'>
            Failed to load sponsors. Use the refresh button to retry.
          </td>
        </tr>,
      );
      console.error('Failed to load sponsors', error);
      return false;
    }
  }

  async function sponsorClickHandler(e) {
    const { action, sponsorId } = e.target.dataset;
    if (action === 'delete') {
      const confirmation = await confirm('WARNING', 'Are you sure you want to delete this sponsor?');
      if (confirmation) {
        try {
          const res = await fetch(`/api/sponsors/${sponsorId}`, { method: 'DELETE' });
          if (!res.ok) throw new Error('Delete failed');
          goTo(currentPage.value);
        } catch {
          alert('Error', 'Failed to delete sponsor');
        }
      }
    }
  }
}

function Plugins({ signal }) {
  const tblBody = Ref();
  const summaryRef = Ref();
  const prevBtn = Ref();
  const nextBtn = Ref();
  const currentPage = Reactive(1);
  const totalPages = Reactive(0);
  const totalCount = Reactive(0);
  const limit = 10;
  let abortController;
  let debounceTimer;
  let searchQuery = '';
  let statusFilter = '';

  const onSearchInput = (e) => {
    searchQuery = e.target.value;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => fetchPlugins(1), 400);
  };

  const onStatusFilter = (e) => {
    statusFilter = e.target.value;
    fetchPlugins(1);
  };

  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(debounceTimer);
      abortController?.abort();
    },
    { once: true },
  );

  async function fetchPlugins(page, keepContent = false) {
    if (!tblBody.el || signal.aborted) return false;
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      page = 1;
    }
    page = Math.max(1, page);
    if (abortController) abortController.abort();
    abortController = new AbortController();
    const requestSignal = abortController.signal;

    const preserveRows = keepContent && Boolean(tblBody.el.querySelector('tr[id], .empty-cell'));
    if (!preserveRows) tblBody.el.innerHTML = '<tr><td colspan="6" class="loading-cell">Loading...</td></tr>';

    let url = `/api/admin/plugins?page=${page}&limit=${limit}`;
    if (statusFilter !== '') {
      url += `&status=${encodeURIComponent(statusFilter)}`;
    }
    if (searchQuery) {
      url += `&search=${encodeURIComponent(searchQuery)}`;
    }

    try {
      const res = await fetch(url, { signal: requestSignal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (requestSignal.aborted) return false;
      if (data.error) throw new Error(data.error);

      const { plugins, pages, total } = data;
      if (pages > 0 && page > pages) return fetchPlugins(pages, keepContent);
      currentPage.value = pages > 0 ? page : 0;
      totalPages.value = pages;
      totalCount.value = total;
      updatePaginationButtons();

      if (summaryRef.el) {
        const start = total === 0 ? 0 : (page - 1) * limit + 1;
        const end = Math.min(page * limit, total);
        summaryRef.el.textContent = `Showing ${start}–${end} of ${total} plugins`;
      }

      if (!total) {
        tblBody.el.innerHTML = '<tr><td colspan="6" class="empty-cell">No plugins found</td></tr>';
        return true;
      }

      const statusLabels = ['Pending', 'Approved', 'Rejected', 'Deleted'];

      tblBody.el.innerHTML = '';
      tblBody.el.append(
        ...plugins.map((p) => (
          <tr id={`plugin-${p.id}`}>
            <td>
              <a href={`/plugin/${p.id}`} style={{ textDecoration: 'none', display: 'flex', flexDirection: 'column', textAlign: 'left', margin: 0 }}>
                {p.name}
                <span>{p.id}</span>
                <span>
                  {Number(p.price) > 0 && <span className='plugin-price'>&#8377;{Number(p.price).toLocaleString()}</span>}
                  <span className='icon download'></span> {Number(p.downloads).toLocaleString()}
                </span>
              </a>
            </td>
            <td>{p.author}</td>
            <td>
              <span className={`status-badge status-${p.status_text}`} data-action='update-status' data-plugin-id={p.id} data-status={p.status}>
                {statusLabels[p.status] || p.status_text} <span className='chevron' />
              </span>
              {p.status === 1 && (
                <button
                  type='button'
                  className={`feature-toggle icon ${p.featured ? 'star' : 'star_outline'}`}
                  title={p.featured ? 'Unfeature plugin' : 'Feature plugin (maximum 3)'}
                  aria-label={p.featured ? 'Unfeature plugin' : 'Feature plugin'}
                  aria-pressed={Boolean(p.featured)}
                  data-action='toggle-featured'
                  data-plugin-id={p.id}
                />
              )}
            </td>
            <td>
              <span className='editor-badge' data-action='update-editor' data-plugin-id={p.id} data-editor={p.supported_editor}>
                {p.supported_editor} <span className='chevron' />
              </span>
            </td>
            <td>{moment(p.created_at).format('DD-MM-YY')}</td>
            <td style={{ textAlign: 'center' }}>
              <span data-action='download-zip' data-plugin-id={p.id} className='icon download plugin-zip' title='Download zip' />
              <span data-action='delete' data-plugin-id={p.id} className='icon delete' />
            </td>
          </tr>
        )),
      );
      return true;
    } catch (err) {
      if (requestSignal.aborted || err?.name === 'AbortError') return false;
      if (preserveRows) {
        console.error('Failed to refresh plugins', err);
        return false;
      }
      currentPage.value = 1;
      totalPages.value = 0;
      totalCount.value = 0;
      updatePaginationButtons();
      if (summaryRef.el) summaryRef.el.textContent = '';
      tblBody.el.innerHTML = '<tr><td colspan="6" class="error-cell"></td></tr>';
      tblBody.el.querySelector('.error-cell').textContent = err.message || 'Failed to load plugins';
      return false;
    }
  }

  function updatePaginationButtons() {
    if (prevBtn.el) prevBtn.el.disabled = currentPage.value <= 1 || totalPages.value < 1;
    if (nextBtn.el) nextBtn.el.disabled = currentPage.value >= totalPages.value || totalPages.value < 1;
  }

  const rowClickHandler = async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const { action, pluginId } = target.dataset;

    if (action === 'download-zip') {
      try {
        await downloadFile(`/api/plugin/zip/${pluginId}`);
      } catch (err) {
        alert('ERROR', err.message);
      }
      return;
    }

    if (action === 'toggle-featured') {
      target.disabled = true;
      try {
        const res = await fetch('/api/admin/plugin', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: pluginId, featured: target.getAttribute('aria-pressed') !== 'true' }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || 'Failed to update featured plugin');
        await fetchPlugins(currentPage.value);
      } catch (err) {
        target.disabled = false;
        alert('ERROR', err.message || err);
      }
      return;
    }

    if (action === 'update-status') {
      e.stopPropagation();
      const currentStatus = target.dataset.status;
      try {
        const statusValue = await select('Change Status', ['Pending', 'Approved', 'Rejected', 'Deleted']);
        if (!statusValue) return;
        const statusMap = { Pending: 0, Approved: 1, Rejected: 2, Deleted: 3 };
        const newStatus = statusMap[statusValue];
        if (String(newStatus) === currentStatus) return;

        const res = await fetch('/api/admin/plugin', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: pluginId, status: newStatus }),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        fetchPlugins(currentPage.value);
      } catch (err) {
        alert('ERROR', err.message || err);
      }
      return;
    }

    if (action === 'update-editor') {
      e.stopPropagation();
      const currentEditor = target.dataset.editor;
      try {
        const editorValue = await select('Change Editor', ['ace', 'cm', 'all']);
        if (!editorValue) return;
        if (editorValue === currentEditor) return;

        const res = await fetch('/api/admin/plugin', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: pluginId, supported_editor: editorValue }),
        });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        fetchPlugins(currentPage.value);
      } catch (err) {
        alert('ERROR', err.message || err);
      }
      return;
    }

    if (action === 'delete') {
      const confirmation = await confirm('WARNING', 'Are you sure you want to delete this plugin?');
      if (!confirmation) return;
      try {
        const res = await fetch(`/api/plugin/${pluginId}?mode=hard`, { method: 'DELETE' });
        const data = await res.json();
        if (data.error) throw new Error(data.error);
        fetchPlugins(currentPage.value);
      } catch (err) {
        alert('ERROR', err.message || err);
      }
    }
  };

  const goTo = (page) => {
    if (page < 1 || (totalPages.value > 0 && page > totalPages.value)) return;
    if (totalPages.value < 1) return;
    fetchPlugins(page);
  };

  const root = (
    <div className='admin-plugins'>
      <div className='table-container'>
        <table className='info plugins-table'>
          <thead>
            <tr>
              <th>
                <Input type='search' name='plugin-search' label='Plugin' placeholder='Search by name' autocomplete='off' oninput={onSearchInput} />
              </th>
              <th>Author</th>
              <th>
                <Input
                  type='select'
                  name='plugin-status'
                  label='Status'
                  options={[
                    { value: '', label: 'All except deleted' },
                    { value: '0', label: 'Pending' },
                    { value: '1', label: 'Approved' },
                    { value: '2', label: 'Rejected' },
                    { value: '3', label: 'Deleted' },
                  ]}
                  onchange={onStatusFilter}
                />
              </th>
              <th>Editor</th>
              <th>Date</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody ref={tblBody} onclick={rowClickHandler} />
        </table>
      </div>
      <small ref={summaryRef} className='summary-text'>
        Loading...
      </small>
      <div className='pagination'>
        <button ref={prevBtn} type='button' onclick={() => goTo(currentPage.value - 1)} title='Previous page' className='icon navigate_before' />
        <span>
          {currentPage}/{totalPages}
        </span>
        <button ref={nextBtn} type='button' onclick={() => goTo(currentPage.value + 1)} title='Next page' className='icon navigate_next' />
      </div>
    </div>
  );
  const refresh = createRefreshButton({
    label: 'Refresh plugins',
    onRefresh: () => fetchPlugins(currentPage.value, true),
    signal,
  });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;
}

/** Updates to published plugins that the security scan held for review. */
function PluginUpdates() {
  const $list = <div className='admin-plugin-updates'>Loading…</div>;
  load();
  return $list;

  async function load() {
    try {
      const res = await fetch('/api/plugin/scans/pending');
      const scans = await res.json();
      if (!res.ok || scans.error) throw new Error(scans.error || `Server error (${res.status})`);
      if (!scans.length) {
        $list.replaceChildren(<p className='muted'>No updates are waiting for review.</p>);
        return;
      }
      $list.replaceChildren(
        <p className='muted'>Held updates stay off the store until approved. Users keep the live version meanwhile.</p>,
        ...scans.map((scan) => (
          <article className='pending-update'>
            <p className='pending-update-title'>
              <a href={`/plugin/${scan.pluginId}/security`}>{scan.pluginName}</a>
              <RecommendationBadge recommendation={scan.recommendation} />
            </p>
            <p className='muted pending-update-meta'>
              {scan.pluginId} · by {scan.author || 'unknown'} · v{scan.previousVersion} → v{scan.version} · {since(scan.createdAt)}
            </p>
            {!!scan.reasons.length && (
              <ul className='scan-reasons'>
                {scan.reasons.map((reason) => (
                  <li>{reason}</li>
                ))}
              </ul>
            )}
            <details className='scan-section'>
              <summary>Scanner evidence</summary>
              <ScanDetails scan={scan} />
            </details>
            <ReviewActions scan={scan} onReviewed={load} />
          </article>
        )),
      );
    } catch (error) {
      $list.textContent = error.message || 'Failed to load pending updates';
    }
  }
}

function Dashboard({ signal }) {
  const root = <div className='admin-dashboard' />;
  const revenueCanvas = Ref();
  const paymentsCanvas = Ref();
  const paymentStatusCanvas = Ref();
  const editorCanvas = Ref();
  const topDevCanvas = Ref();
  const providerStatusCanvas = Ref();
  let ready = false;
  const destroyCharts = () => {
    for (const canvas of root.querySelectorAll('canvas')) Chart.getChart(canvas)?.destroy();
  };
  signal.addEventListener('abort', destroyCharts, { once: true });
  const refresh = createRefreshButton({ label: 'Refresh dashboard', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function load() {
    try {
      const [statsRes, analyticsRes, usdRateRes] = await Promise.all([
        fetch('/api/admin/', { signal }),
        fetch('/api/admin/analytics', { signal }),
        fetch('/api/admin/exchange-rate/usd', { signal }).catch(() => null),
      ]);
      if (!statsRes.ok || !analyticsRes.ok) throw new Error('Failed to load dashboard data');
      const stats = await statsRes.json();
      const analytics = await analyticsRes.json();
      const usdRateData = usdRateRes?.ok ? await usdRateRes.json() : null;
      const usdRate = Number(usdRateData?.rate);
      const validUsdRate = Number.isFinite(usdRate) && usdRate > 0 ? usdRate : null;
      if (signal.aborted) return false;

      const cards = (
        <div className='dashboard-grid'>
          <Card title='Total Users' value={stats.users} icon='person' />
          <Card title='Total Plugins' value={stats.plugins || 0} icon='extension' />
          <Card title='Total Sponsors' value={stats.sponsors || 0} icon='favorite' />
          <Card title='Amount Paid' value={stats.amountPaid || 0} currency={true} usdRate={validUsdRate} icon='account_balance' />
          <Card title='Plugin Sales' value={stats.pluginSales || 0} currency={true} usdRate={validUsdRate} icon='shopping_cart' />
          <Card title='Plugin Downloads' value={stats.pluginDownloads || 0} icon='download' />
        </div>
      );
      if (ready) root.querySelector('.dashboard-grid').replaceWith(cards);
      else
        root.replaceChildren(
          cards,
          <div className='charts-grid'>
            <div className='chart-card'>
              <h3>Monthly Revenue (INR)</h3>
              <div className='chart-container'>
                <canvas ref={revenueCanvas} />
              </div>
            </div>
            <div className='chart-card'>
              <h3>Monthly Payments (INR)</h3>
              <div className='chart-container'>
                <canvas ref={paymentsCanvas} />
              </div>
            </div>
            <div className='chart-card'>
              <h3>Top Developers (INR)</h3>
              <div className='chart-container chart-container--tall'>
                <canvas ref={topDevCanvas} />
              </div>
            </div>
            <div className='chart-card'>
              <h3>Orders: Provider vs Status</h3>
              <div className='chart-container'>
                <canvas ref={providerStatusCanvas} />
              </div>
            </div>
            <div className='chart-card'>
              <h3>Payment Status</h3>
              <div className='chart-container chart-container--small'>
                <canvas ref={paymentStatusCanvas} />
              </div>
            </div>
            <div className='chart-card'>
              <h3>Editor Distribution</h3>
              <div className='chart-container chart-container--small'>
                <canvas ref={editorCanvas} />
              </div>
            </div>
          </div>,
        );

      initChart(revenueCanvas, () => lineChartConfig(analytics.monthlyRevenue, 'Revenue (INR)', '#22c55e', true), 'Monthly Revenue');
      initChart(paymentsCanvas, () => lineChartConfig(analytics.monthlyPayments, 'Payments (INR)', '#3b82f6', true), 'Monthly Payments');
      initChart(topDevCanvas, () => horizontalBarChartConfig(analytics.topDevelopers, 'name', 'total'), 'Top Developers');
      initChart(providerStatusCanvas, () => providerStatusChartConfig(analytics.providerStatus), 'Orders by Provider and Status');
      initChart(paymentStatusCanvas, () => doughnutChartConfig(analytics.paymentStatus, 'status', 'count'), 'Payment Status');
      initChart(editorCanvas, () => doughnutChartConfig(analytics.editorDistribution, 'editor', 'count'), 'Editor Distribution');
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load dashboard data', error);
      if (!ready) root.innerHTML = '<div class="error">Failed to load dashboard data. Use the refresh button to retry.</div>';
      return false;
    }
  }
}

function initChart(canvasRef, createConfig, label) {
  const canvas = canvasRef.el;
  let instance;
  createChartSafely({
    createChart: () => {
      instance = Chart.getChart(canvas);
      canvas.parentElement?.querySelector('.chart-error')?.remove();
      canvas.parentElement?.classList.remove('chart-container--error');
      const config = createConfig();
      if (!instance) return new Chart(canvas, config);
      instance.data = config.data;
      instance.options = config.options;
      if (instance.config.plugins) instance.config.plugins.splice(0, instance.config.plugins.length, ...(config.plugins || []));
      instance.update('none');
      return instance;
    },
    onError: (error) => {
      console.error(`Failed to render ${label} chart`, error);
      instance?.destroy();
      showChartFallback(canvas);
    },
  });
}

function showChartFallback(canvas) {
  const container = canvas?.parentElement;
  if (!container) return;

  const message = document.createElement('div');
  message.className = 'chart-error';
  message.textContent = 'Chart unavailable';
  container.classList.add('chart-container--error');
  container.querySelector('.chart-error')?.remove();
  container.append(message);
}

function lineChartConfig(rows, label, color = '#3b82f6', currency = false) {
  const months = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const dataMap = {};
  for (const row of rows) {
    dataMap[row.month] = Number(row.total || row.count || 0);
  }
  const values = months.map((m) => dataMap[m] || 0);

  return {
    type: 'line',
    data: {
      labels: months.map((m) => {
        const [yr, mo] = m.split('-');
        return `${monthNames[Number(mo) - 1].slice(0, 3)} '${yr.slice(2)}`;
      }),
      datasets: [
        {
          label,
          data: values,
          borderColor: color,
          backgroundColor: `${color}1a`,
          fill: true,
          tension: 0.3,
          pointBackgroundColor: color,
          pointRadius: 3,
          pointHoverRadius: 5,
        },
      ],
    },
    options: chartBaseOptions({ currency }),
  };
}

function doughnutChartConfig(rows, labelKey, valueKey) {
  const labels = rows.map((r) => r[labelKey]);
  const values = rows.map((r) => Number(r[valueKey]) || 0);
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6'];

  return {
    type: 'doughnut',
    data: {
      labels,
      datasets: [
        {
          data: values,
          backgroundColor: colors.slice(0, rows.length),
          borderColor: 'rgba(0,0,0,0.2)',
          borderWidth: 1,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: chartLegendLabels(),
        },
        tooltip: {
          callbacks: {
            label: (context) => `${context.label}: ${formatExactNumber(context.raw)}`,
          },
        },
      },
    },
    plugins: [
      {
        id: 'doughnutPercentLabels',
        afterDatasetsDraw(chart) {
          drawDoughnutPercentLabels(chart, total);
        },
      },
    ],
  };
}

function horizontalBarChartConfig(rows, labelKey, valueKey) {
  const names = rows.map((r) => r[labelKey] || 'Unknown');
  const values = rows.map((r) => Number(r[valueKey]) || 0);
  const colors = ['#22c55e', '#3b82f6', '#f59e0b', '#8b5cf6', '#ef4444', '#06b6d4', '#a855f7', '#ec4899', '#84cc16', '#f97316'];

  return {
    type: 'bar',
    data: {
      labels: names,
      datasets: [
        {
          label: 'Earnings (INR)',
          data: values,
          backgroundColor: names.map((_, i) => colors[i % colors.length]),
          borderColor: 'rgba(0,0,0,0.2)',
          borderWidth: 1,
          borderRadius: 4,
        },
      ],
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (context) => `${context.dataset.label}: ${formatExactNumber(context.raw, { currency: true })}`,
          },
        },
      },
      scales: {
        x: {
          ticks: {
            color: 'rgba(255,255,255,0.5)',
            font: { size: 11 },
            callback: (value) => formatCompactNumber(value, { currency: true }),
            maxTicksLimit: 6,
          },
          grid: { color: 'rgba(255,255,255,0.06)' },
          beginAtZero: true,
        },
        y: {
          ticks: { color: 'rgba(255,255,255,0.7)', font: { size: 12 }, padding: 8 },
          grid: { display: false },
        },
      },
    },
  };
}

function providerStatusChartConfig(rows) {
  const providerLabels = [...new Set(rows.map((r) => r.provider))];
  const statuses = [...new Set(rows.map((r) => r.status))];
  const colorMap = { Successful: '#22c55e', Failed: '#ef4444', Other: '#f59e0b' };
  const providerNameMap = { google_play: 'Google Play', razorpay: 'Razorpay' };

  const dataMap = {};
  for (const row of rows) {
    if (!dataMap[row.status]) dataMap[row.status] = {};
    dataMap[row.status][row.provider] = (dataMap[row.status][row.provider] || 0) + Number(row.count);
  }

  const datasets = statuses.map((status) => ({
    label: status,
    data: providerLabels.map((p) => dataMap[status]?.[p] || 0),
    backgroundColor: colorMap[status] || '#8b5cf6',
    borderColor: 'rgba(0,0,0,0.2)',
    borderWidth: 1,
  }));

  return {
    type: 'bar',
    data: {
      labels: providerLabels.map((p) => providerNameMap[p] || p),
      datasets,
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'bottom',
          labels: chartLegendLabels(),
        },
        tooltip: {
          callbacks: {
            label: (context) => `${context.dataset.label}: ${formatExactNumber(context.raw)}`,
          },
        },
      },
      scales: {
        x: {
          ticks: { color: 'rgba(255,255,255,0.5)', font: { size: 11 }, maxTicksLimit: 6 },
          grid: { color: 'rgba(255,255,255,0.06)' },
        },
        y: {
          ticks: {
            color: 'rgba(255,255,255,0.5)',
            font: { size: 11 },
            callback: (value) => formatCompactNumber(value),
            maxTicksLimit: 6,
          },
          grid: { color: 'rgba(255,255,255,0.06)' },
          beginAtZero: true,
        },
      },
    },
    plugins: [
      {
        id: 'barValueLabels',
        afterDatasetsDraw(chart) {
          drawBarValueLabels(chart, formatCompactNumber);
        },
      },
    ],
  };
}

function chartBaseOptions({ currency = false } = {}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: (context) => `${context.dataset.label}: ${formatExactNumber(context.raw, { currency })}`,
        },
      },
    },
    scales: {
      x: {
        ticks: { color: 'rgba(255,255,255,0.5)', font: { size: 11 }, maxTicksLimit: 6, autoSkip: true },
        grid: { color: 'rgba(255,255,255,0.06)' },
      },
      y: {
        ticks: {
          color: 'rgba(255,255,255,0.5)',
          font: { size: 11 },
          callback: (value) => formatCompactNumber(value, { currency }),
          maxTicksLimit: 6,
        },
        grid: { color: 'rgba(255,255,255,0.06)' },
        beginAtZero: true,
      },
    },
  };
}

function chartLegendLabels() {
  const compact = window.matchMedia('(max-width: 420px)').matches;
  return {
    color: 'rgba(255,255,255,0.7)',
    padding: compact ? 8 : 14,
    font: { size: compact ? 10 : 12 },
    boxWidth: compact ? 10 : 14,
    boxHeight: compact ? 10 : 14,
  };
}

const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Card component to display title and content
 * @param {object} props
 * @param {string} props.title
 * @param {number|string} [props.value]
 * @param {boolean} [props.currency]
 * @param {number|null} [props.usdRate]
 * @param {string} props.icon
 */
function Card({ title, value, currency = false, usdRate = null, icon }) {
  const compactValue = formatCompactNumber(value, { currency });
  const exactValue = formatExactNumber(value, { currency });
  const usdValue = currency ? convertInrToUsd(value, usdRate) : null;
  const compactUsdValue = usdValue === null ? null : formatCompactUsd(usdValue);
  const exactUsdValue = usdValue === null ? null : formatExactUsd(usdValue);
  const tooltip = exactUsdValue ? `${title}: ${exactValue} (≈ ${exactUsdValue} USD)` : `${title}: ${exactValue}`;
  return (
    <div className='card'>
      <div className='card-header'>
        <span className='title'>{title}</span>
        <span className={`card-icon icon ${icon}`} aria-hidden='true' />
      </div>
      <span className='content card-values' title={tooltip}>
        <span className='primary-value'>{compactValue}</span>
        {compactUsdValue && <span className='secondary-currency'>≈ {compactUsdValue}</span>}
      </span>
    </div>
  );
}

function AppSettings() {
  const priceRef = Ref();
  const thresholdRef = Ref();
  const priceStatusRef = Ref();
  const thresholdStatusRef = Ref();
  const paypalRef = Ref();
  const paypalStatusRef = Ref();

  (async () => {
    try {
      const res = await fetch('/api/admin/config');
      const config = await res.json();
      if (priceRef.el) {
        priceRef.el.value = config.acode_pro_price;
      }
      if (thresholdRef.el) {
        thresholdRef.el.value = config.payment_threshold;
      }
      if (paypalRef.el && config.paypal_payouts_enabled !== undefined) {
        paypalRef.el.checked = config.paypal_payouts_enabled === '1';
        paypalRef.el.disabled = false;
      }
    } catch {
      const msg = 'Failed to load config';
      if (priceStatusRef.el) priceStatusRef.el.textContent = msg;
      if (thresholdStatusRef.el) thresholdStatusRef.el.textContent = msg;
      if (paypalStatusRef.el) paypalStatusRef.el.textContent = msg;
    }
  })();

  const onSave = async (key) => {
    let value;
    let numValue;

    if (key === 'acode_pro_price') {
      if (!priceRef.el) return;
      value = priceRef.el.value;
      numValue = Number(value);
      if (Number.isNaN(numValue) || numValue <= 0) {
        alert('ERROR', 'Price must be a positive number');
        return;
      }
    } else if (key === 'payment_threshold') {
      if (!thresholdRef.el) return;
      value = thresholdRef.el.value;
      numValue = Number(value);
      if (Number.isNaN(numValue) || numValue <= 0 || !Number.isInteger(numValue)) {
        alert('ERROR', 'Threshold must be a positive integer');
        return;
      }
    }

    const statusEl = key === 'acode_pro_price' ? priceStatusRef.el : thresholdStatusRef.el;
    if (!statusEl) return;

    try {
      const res = await fetch('/api/admin/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value }),
      });
      const json = await res.json();
      if (json.error) {
        alert('ERROR', json.error);
      } else {
        statusEl.textContent = 'Saved!';
        setTimeout(() => {
          statusEl.textContent = '';
        }, 2000);
      }
    } catch {
      alert('ERROR', 'Failed to save config');
    }
  };

  const onPayPalToggle = async () => {
    const { el } = paypalRef;
    const value = el.checked;
    el.disabled = true;
    paypalStatusRef.el.textContent = 'Saving...';

    try {
      const res = await fetch('/api/admin/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'paypal_payouts_enabled', value }),
      });
      const json = await res.json();
      if (json.error) throw new Error(json.error);
      paypalStatusRef.el.textContent = value ? 'PayPal is on' : 'PayPal is off';
      setTimeout(() => {
        paypalStatusRef.el.textContent = '';
      }, 2000);
    } catch (error) {
      el.checked = !value;
      paypalStatusRef.el.textContent = '';
      alert('ERROR', error.message || 'Failed to save config');
    } finally {
      el.disabled = false;
    }
  };

  return (
    <div className='app-settings'>
      <div className='setting-row'>
        <div className='setting-input'>
          <Input id='admin-pro-price' inputRef={priceRef} type='number' min={1} step={1} label='Acode Pro price (INR)' placeholder='370' />
          <button type='button' onclick={() => onSave('acode_pro_price')}>
            Save
          </button>
          <span ref={priceStatusRef} className='status' role='status' />
        </div>
      </div>
      <div className='setting-row'>
        <div className='setting-input'>
          <Input
            id='admin-payment-threshold'
            inputRef={thresholdRef}
            type='number'
            min={1}
            step={1}
            label='Payment threshold (INR)'
            placeholder='15000'
          />
          <button type='button' onclick={() => onSave('payment_threshold')}>
            Save
          </button>
          <span ref={thresholdStatusRef} className='status' role='status' />
        </div>
      </div>
      <div className='setting-row'>
        <label className='setting-toggle'>
          <span>
            PayPal payouts
            <small>When off, developers cannot add PayPal, and payouts to PayPal defaults are held until they choose another method.</small>
          </span>
          <input ref={paypalRef} type='checkbox' disabled={true} onchange={onPayPalToggle} />
        </label>
        <span ref={paypalStatusRef} className='status' role='status' />
      </div>
    </div>
  );
}

function Users({ signal }) {
  const currentPage = Reactive(1);
  const totalPages = Reactive(0);
  const limit = 10;
  const ref = Ref();
  let requestController;
  let debounceTimer;
  let name = '';
  let email = '';
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(debounceTimer);
      requestController?.abort();
    },
    { once: true },
  );

  const oninput = (e) => {
    const { value } = e.target;
    if (e.target.name === 'name') {
      name = value;
    } else {
      email = value;
    }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => goTo(1), 500);
  };

  const root = (
    <div className='users'>
      <div className='table-container'>
        <table className='info'>
          <thead>
            <tr>
              <th>ID</th>
              <th>
                <Input oninput={oninput} name='name' type='search' label='Name' placeholder='Search by name' />
              </th>
              <th>
                <Input oninput={oninput} name='email' type='search' label='Email' placeholder='Search by email' />
              </th>
              <th>Joined</th>
              <th>Delete</th>
            </tr>
          </thead>
          <tbody on:click={clickHandler} ref={ref} />
        </table>
      </div>
      <div className='pagination'>
        <button type='button' onclick={() => goTo(currentPage.value - 1)} title='previous page' className='icon navigate_before' /> {currentPage}/
        {totalPages} <button type='button' onclick={() => goTo(currentPage.value + 1)} title='next page' className='icon navigate_next' />
      </div>
    </div>
  );

  const refresh = createRefreshButton({
    label: 'Refresh users',
    onRefresh: () => goTo(currentPage.value),
    signal,
  });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  /**
   * Go to a specific page
   * @param {number} page
   * @returns
   */
  async function goTo(page) {
    if (signal.aborted) return false;
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
      page = 1;
    }
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    if (page < 1) {
      page = 1;
    } else if (totalPages.value > 0 && page > totalPages.value) {
      page = totalPages.value;
    }

    let apiUrl = `/api/admin/users?page=${page}&limit=${limit}`;

    if (name) {
      apiUrl += `&name=${encodeURIComponent(name)}`;
    }
    if (email) {
      apiUrl += `&email=${encodeURIComponent(email)}`;
    }

    try {
      const res = await fetch(apiUrl, { signal: requestSignal });
      if (!res.ok) throw new Error('Failed to load users');
      const { users, pages } = await res.json();
      if (requestSignal.aborted) return false;
      if (!Array.isArray(users)) throw new Error('Invalid user response');
      const pageCount = pages || 0;
      if (pageCount > 0 && page > pageCount) return goTo(pageCount);
      totalPages.value = pageCount;
      currentPage.value = pageCount === 0 ? 0 : page;
      ref.innerHTML = '';
      if (users.length === 0) {
        ref.innerHTML = '<tr><td colspan="5" class="empty-cell">No users found</td></tr>';
        return true;
      }
      ref.append(
        ...users.map((user) => (
          <tr id={`user-${user.id}`}>
            <td>
              <a href={`/profile/${user.id}`}>{user.id}</a>
            </td>
            <td>{user.name}</td>
            <td>{user.email}</td>
            <td>{moment(user.created_at).format('DD-MM-YY')}</td>
            <td style={{ textAlign: 'center' }}>
              <span data-action='delete' data-user-id={user.id} className='icon delete' />
            </td>
          </tr>
        )),
      );
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      ref.el.querySelector('[data-load-error]')?.remove();
      ref.append(
        <tr data-load-error>
          <td colSpan='5' role='alert'>
            Failed to load users. Use the refresh button to retry.
          </td>
        </tr>,
      );
      console.error('Failed to load users', error);
      return false;
    }
  }
}

/**
 * Click event handler
 * @param {MouseEvent} e
 */
async function clickHandler(e) {
  const { target } = e;
  const { action } = target.dataset;
  if (action === 'delete') {
    const { userId } = e.target.dataset;
    const confirmation = await confirm('WARNING', 'Are you sure you want to delete this user?');
    if (confirmation) {
      await deleteUser(userId);
      app.get(`#user-${userId}`)?.remove();
    }
  }
}

/**
 * Delete user
 * @param {string} id
 */
async function deleteUser(id) {
  const res = await fetch(`api/admin/user/${id}`, {
    method: 'DELETE',
  });
  const json = await res.json();
  if (json.error) {
    alert('ERROR', json.error);
  } else {
    alert('Success', 'User deleted successfully');
  }
}

function EmailUsers() {
  const recipientCount = Reactive(0);
  const sendBtn = Ref();
  let filter = 'all';
  let subject = '';
  let message = '';

  const fetchCount = async (selectedFilter) => {
    const res = await fetch(`api/admin/email-recipients-count?filter=${selectedFilter}`);
    const json = await res.json();
    recipientCount.value = json.count;
  };

  fetchCount(filter);

  const onFilterChange = (e) => {
    filter = e.target.value;
    fetchCount(filter);
  };

  const onSend = async () => {
    if (!subject.trim() || !message.trim()) {
      alert('ERROR', 'Subject and message are required');
      return;
    }
    const confirmation = await confirm('Confirm', `Send email to ${recipientCount.value} recipient(s)?`);
    if (!confirmation) return;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';
    try {
      const res = await fetch('api/admin/send-email', {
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
  };

  return (
    <div className='email-users'>
      <div className='email-form'>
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
        <button ref={sendBtn} type='button' onclick={onSend} className='send-btn'>
          Send Email
        </button>
      </div>
    </div>
  );
}

function Payments() {
  const tblBody = Ref();
  const summaryRef = Ref();
  const prevBtn = Ref();
  const nextBtn = Ref();
  const currentPage = Reactive(1);
  const totalPages = Reactive(0);
  const totalCount = Reactive(0);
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

  tblBody.onref = () => fetchPayments(1);

  async function fetchPayments(page) {
    if (!tblBody.el) return;

    if (abortController) abortController.abort();
    abortController = new AbortController();

    tblBody.el.innerHTML = '<tr><td colspan="6" class="loading-cell">Loading...</td></tr>';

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

      currentPage.value = page;
      totalPages.value = pages;
      totalCount.value = total;
      updatePaginationButtons();

      if (summaryRef.el) {
        const start = total === 0 ? 0 : (page - 1) * limit + 1;
        const end = Math.min(page * limit, total);
        summaryRef.el.textContent = `Showing ${start}–${end} of ${total} payments`;
      }

      if (!total) {
        tblBody.el.innerHTML = '<tr><td colspan="6" class="empty-cell">No payments found</td></tr>';
        return;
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
              <span className={`status-badge status-${p.status}`} data-action='update-status' data-id={p.id}>
                {p.status} <span className='chevron' />
              </span>
            </td>
            <td>{moment(p.created_at).format('DD-MM-YY')}</td>
          </tr>
        )),
      );
    } catch (err) {
      if (err?.name === 'AbortError') return;

      currentPage.value = 1;
      totalPages.value = 0;
      totalCount.value = 0;
      updatePaginationButtons();
      if (summaryRef.el) summaryRef.el.textContent = '';
      tblBody.el.innerHTML = '<tr><td colspan="6" class="error-cell"></td></tr>';
      tblBody.el.querySelector('.error-cell').textContent = err.message || 'Failed to load payments';
    }
  }

  function updatePaginationButtons() {
    if (prevBtn.el) prevBtn.el.disabled = currentPage.value <= 1 || totalPages.value < 1;
    if (nextBtn.el) nextBtn.el.disabled = currentPage.value >= totalPages.value || totalPages.value < 1;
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

  return (
    <div className='admin-payments'>
      <div className='table-container'>
        <table className='info payments-table'>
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
      <small ref={summaryRef} className='summary-text'>
        Loading...
      </small>
      <div className='pagination'>
        <button ref={prevBtn} type='button' onclick={() => goTo(currentPage.value - 1)} title='Previous page' className='icon navigate_before' />
        <span>
          {currentPage}/{totalPages}
        </span>
        <button ref={nextBtn} type='button' onclick={() => goTo(currentPage.value + 1)} title='Next page' className='icon navigate_next' />
      </div>
    </div>
  );
}

function Modes() {
  const listRef = Ref();
  const statusRef = Ref();

  function attachAutocomplete(input) {
    let searchTimer;
    let dropdown;
    let abortController;

    const text = (s) => document.createTextNode(s);

    const hideDropdown = () => {
      if (dropdown) {
        dropdown.remove();
        dropdown = null;
      }
    };

    const showDropdown = (items) => {
      hideDropdown();
      dropdown = document.createElement('div');
      dropdown.className = 'mode-autocomplete';
      for (const item of items) {
        const el = document.createElement('div');
        el.className = 'mode-autocomplete-item';
        el.append(text(item.id), text(' — '), text(item.name));
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          const val = input.value;
          const lastComma = val.lastIndexOf(',');
          const ids = val
            .slice(0, lastComma + 1)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          ids.push(item.id);
          input.value = ids.join(', ');
          hideDropdown();
          input.focus();
        });
        dropdown.append(el);
      }
      const rect = input.getBoundingClientRect();
      dropdown.style.top = `${rect.bottom + window.scrollY}px`;
      dropdown.style.left = `${rect.left + window.scrollX}px`;
      dropdown.style.minWidth = `${rect.width}px`;
      document.body.append(dropdown);
    };

    input.addEventListener('input', () => {
      const val = input.value;
      const lastComma = val.lastIndexOf(',');
      const segment = val.slice(lastComma + 1).trim();
      if (segment.length < 2) {
        hideDropdown();
        return;
      }
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        if (abortController) abortController.abort();
        abortController = new AbortController();
        try {
          const res = await fetch(`/api/admin/plugins/search?q=${encodeURIComponent(segment)}`, { signal: abortController.signal });
          const items = await res.json();
          if (items.length) showDropdown(items);
          else hideDropdown();
        } catch {
          // aborted
        }
      }, 300);
    });

    input.addEventListener('blur', () => {
      setTimeout(hideDropdown, 150);
    });

    input.addEventListener('keydown', (e) => {
      if (!dropdown) return;
      const items = dropdown.querySelectorAll('.mode-autocomplete-item');
      const active = dropdown.querySelector('.mode-autocomplete-item.active');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (active) {
          active.classList.remove('active');
          const next = active.nextElementSibling || items[0];
          next.classList.add('active');
        } else {
          items[0]?.classList.add('active');
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (active) {
          active.classList.remove('active');
          const prev = active.previousElementSibling || items[items.length - 1];
          prev.classList.add('active');
        } else {
          items[items.length - 1]?.classList.add('active');
        }
      } else if (e.key === 'Enter') {
        if (active) {
          e.preventDefault();
          active.dispatchEvent(new Event('mousedown', { bubbles: true }));
        }
      } else if (e.key === 'Escape') {
        hideDropdown();
      }
    });
  }

  const createFormRow = (modeItem = {}) => {
    const inputRef = Ref();
    const regex = modeItem.regex || modeItem.mode || '';
    const row = (
      <div className='mode-form-row'>
        <div className='mode-regex'>
          <Input type='text' name='mode-regex' label='Extension regex' placeholder='e.g. ^(csv|tsv)$' value={regex} autocomplete='off' />
        </div>
        <div className='mode-plugins'>
          <Input
            inputRef={inputRef}
            type='text'
            name='mode-plugins'
            label='Plugin IDs'
            placeholder='Search & add plugin IDs'
            value={Array.isArray(modeItem.pluginIds) ? modeItem.pluginIds.join(', ') : ''}
            autocomplete='off'
          />
        </div>
        <button
          type='button'
          className='icon delete mode-delete'
          onclick={(e) => {
            e.target.closest('.mode-form-row').remove();
          }}
        />
      </div>
    );
    inputRef.onref = (el) => {
      if (el) attachAutocomplete(el);
    };
    return row;
  };

  (async () => {
    try {
      const res = await fetch('/api/admin/modes');
      if (!res.ok) {
        if (statusRef.el) statusRef.el.textContent = 'Failed to load modes';
        return;
      }
      const json = await res.json();
      if (Array.isArray(json)) {
        for (const m of json) {
          const row = createFormRow(m);
          listRef.el.append(row);
        }
      }
    } catch {
      if (statusRef.el) statusRef.el.textContent = 'Failed to load modes';
    }
  })();

  const onAdd = () => {
    const row = createFormRow();
    listRef.el.append(row);
  };

  const onSave = async () => {
    const rows = listRef.el.querySelectorAll('.mode-form-row');
    const modes = [];
    for (const row of rows) {
      const regex = row.querySelector('[name="mode-regex"]').value.trim();
      const pluginIdsRaw = row.querySelector('[name="mode-plugins"]').value.trim();
      if (!regex) {
        alert('ERROR', 'Extension regex is required for each entry');
        return;
      }
      try {
        new RegExp(regex);
      } catch (err) {
        alert('ERROR', `Invalid regex "${regex}": ${err.message}`);
        return;
      }
      const pluginIds = pluginIdsRaw
        ? pluginIdsRaw
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        : [];
      modes.push({ regex, pluginIds });
    }
    try {
      const res = await fetch('/api/admin/modes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modes }),
      });
      const json = await res.json();
      if (json.error) {
        alert('ERROR', json.error);
      } else {
        statusRef.el.textContent = 'Saved!';
        setTimeout(() => {
          if (statusRef.el) statusRef.el.textContent = '';
        }, 2000);
      }
    } catch {
      alert('ERROR', 'Failed to save modes');
    }
  };

  return (
    <div className='modes'>
      <div ref={listRef} className='mode-list' />
      <div className='mode-actions'>
        <button type='button' onclick={onAdd} className='mode-add-btn'>
          + Add Mode
        </button>
        <button type='button' onclick={onSave} className='mode-save-btn'>
          Save All
        </button>
        <span ref={statusRef} className='status' />
      </div>
    </div>
  );
}
