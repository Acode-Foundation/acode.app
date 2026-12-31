import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import select from 'components/dialogs/select';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Badge, createPagination, IconButton } from 'components/ui';
import createBoard, { barList, countRows, pluginRows } from 'components/ui/board';
import Card from 'components/ui/card';
import { dailyCountConfig } from 'components/ui/charts';
import { BOARDS, skeletonRows } from 'components/ui/skeleton';
import Ref from 'html-tag-js/ref';
import { formatRupees } from 'lib/formatNumber';
import { downloadFile } from 'lib/helpers';
import { pluginIcon } from 'lib/pluginIcon';
import moment from 'moment';
import listInsights, { showList } from './listInsights';

const STATUSES = [{ text: 'Pending', tone: 'warning' }, { text: 'Approved', tone: 'good' }, { text: 'Rejected', tone: 'bad' }, { text: 'Deleted' }];

const EDITORS = { cm: 'CodeMirror', ace: 'Ace', all: 'All editors' };

export default function Plugins({ signal }) {
  const tblBody = Ref();
  const pagination = createPagination((page) => goTo(page));
  const { currentPage, totalPages } = pagination;
  const limit = 10;
  let abortController;
  let debounceTimer;
  let searchQuery = '';
  let statusFilter = '';
  let sort = '';
  let shownQuery;
  /** The rows are from before a change, or of another search. Until others are shown, so also if a refresh replaces the reload. */
  let outdated = false;
  let insights;
  let rows = [];
  const statusRef = Ref();
  const listRef = Ref();
  const cards = createBoard({ signal, skeleton: BOARDS.plugins });
  const details = createBoard({ signal, skeleton: [{ charts: 1 }, { panels: [8, 8, 8, 3] }] });
  const loadInsights = listInsights({ section: 'plugins', boards: [cards, details], render: renderInsights, signal });

  const onSearchInput = (e) => {
    searchQuery = e.target.value.trim();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => fetchPlugins(1), 400);
  };

  const onStatusFilter = (e) => {
    statusFilter = e.target.value;
    if (insights) renderInsights(insights);
    fetchPlugins(1);
  };

  const onSort = (e) => {
    sort = e.target.value;
    fetchPlugins(1);
  };

  function openStatus(status) {
    statusFilter = status;
    if (statusRef.el) statusRef.el.value = status;
    renderInsights(insights);
    fetchPlugins(1);
    showList(listRef.el);
  }

  function renderInsights(data) {
    insights = data;
    const { status, downloads, reviews, votes } = data;
    const statusCard = (id, props) => ({ id: `status${id}`, node: <Card {...props} pressed={statusFilter === id} onclick={() => openStatus(id)} /> });
    cards.update([
      statusCard('1', { title: 'Published', value: status.approved, icon: 'extension', note: `${data.free} free, ${data.paid} paid` }),
      statusCard('0', { title: 'Pending', value: status.pending, icon: 'hourglass_empty' }),
      { id: 'added', node: <Card title='New, 30 days' value={data.added.count} trend={data.added} icon='add' /> },
      { id: 'month', node: <Card title='Downloads, 30 days' value={downloads.month.count} trend={downloads.month} icon='download' /> },
      {
        id: 'downloads',
        node: <Card title='All downloads' value={downloads.total} icon='download' note={`${downloads.today.toLocaleString()} today`} />,
      },
      { id: 'reviews', node: <Card title='Reviews' value={reviews.total} icon='chat_bubble' note={`${reviews.month.count} in 30 days`} /> },
      {
        id: 'updated',
        node: <Card title='Updated, 30 days' value={data.updated} icon='published_with_changes' note={`${data.stale} not for a year`} />,
      },
      { id: 'featured', node: <Card title='Featured' value={data.featured} text={`${data.featured} of 3`} icon='star' /> },
    ]);
    details.update([
      {
        id: 'daily',
        wide: true,
        chart: { title: 'Downloads per day', config: () => dailyCountConfig(downloads.daily, 'Downloads', '#199e70') },
      },
      { id: 'trending', node: barList({ title: 'Most downloaded, 30 days', rows: pluginRows(data.trending) }) },
      { id: 'most', node: barList({ title: 'Most downloaded, all time', rows: pluginRows(data.mostDownloaded) }) },
      {
        id: 'selling',
        node: barList({
          title: 'Best selling',
          rows: pluginRows(data.bestSelling, ({ amount }) => formatRupees(amount), 'amount'),
          note: 'Google Play orders count after its fee, once calculated.',
        }),
      },
      { id: 'editors', node: barList({ title: 'Supported editors', rows: countRows(data.editors) }) },
      {
        id: 'votes',
        node: barList({
          title: 'Votes',
          rows: countRows([
            { name: 'Up', count: votes.up },
            { name: 'Down', count: votes.down },
          ]),
        }),
      },
    ]);
  }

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
   * @param {boolean} [keepContent] Keeps the rows if it fails. Not after a change, because they would show the state before it
   * @param {string} [message] Shown below the kept rows
   */
  async function fetchPlugins(page, keepContent = false, message) {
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

    const hasRows = Boolean(tblBody.el.querySelector('tr[id], .empty-cell'));
    if (!hasRows) tblBody.el.replaceChildren(...skeletonRows({ columns: 6 }));

    let query = '';
    if (statusFilter !== '') query += `&status=${encodeURIComponent(statusFilter)}`;
    if (sort) query += `&sort=${sort}`;
    if (searchQuery) query += `&search=${encodeURIComponent(searchQuery)}`;
    if (!keepContent || query !== shownQuery) outdated = true;
    pagination.start(page, query);

    try {
      const res = await fetch(`/api/admin/plugins?page=${page}&limit=${limit}${query}`, { signal: requestSignal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (requestSignal.aborted) return false;
      if (data.error) throw new Error(data.error);

      const { plugins, pages, total } = data;
      if (pages > 0 && page > pages) return fetchPlugins(pages, keepContent, message);
      currentPage.value = pages > 0 ? page : 0;
      totalPages.value = pages;
      shownQuery = query;
      outdated = false;

      const start = total === 0 ? 0 : (page - 1) * limit + 1;
      const end = Math.min(page * limit, total);
      pagination.summary.textContent = `Showing ${start}–${end} of ${total} plugins`;

      if (!total) {
        pagination.show(() => {
          tblBody.el.innerHTML = '<tr><td colspan="6" class="empty-cell">No plugins found</td></tr>';
        });
        return true;
      }

      const shown = plugins.map((p) => (
        <tr id={`plugin-${p.id}`}>
          <td>
            <a className='plugin-cell' href={`/plugin/${p.id}`}>
              <img {...pluginIcon(p.id, 40)} alt='' width='40' height='40' loading='lazy' />
              <strong>{p.name}</strong>
              <span className='plugin-id' title={p.id}>
                {p.id}
              </span>
              <span className='plugin-stats'>
                {p.version && <span>v{p.version}</span>}
                {Number(p.price) > 0 && <span>&#8377;{Number(p.price).toLocaleString()}</span>}
                {pluginStat('download', 'Downloads', p.downloads)}
                {Boolean(p.votes_up || p.votes_down) && (
                  <span className='plugin-votes'>
                    {pluginStat('thumb_up', 'Recommended', p.votes_up)}
                    {pluginStat('thumb_down', 'Not recommended', p.votes_down)}
                  </span>
                )}
              </span>
            </a>
          </td>
          <td>
            <a className='plugin-owner' title={p.author} href={`/profile/${p.user_id}`}>
              {p.author}
            </a>
          </td>
          <td>
            <Badge {...(STATUSES[p.status] || { text: p.status_text })} menu={true} data-action='update-status' data-plugin-id={p.id} />
            {p.status === 1 && (
              <IconButton
                className='feature-toggle'
                icon={p.featured ? 'star' : 'star_outline'}
                label={p.featured ? 'Unfeature plugin' : 'Feature plugin (maximum 3)'}
                aria-pressed={String(Boolean(p.featured))}
                data-action='toggle-featured'
                data-plugin-id={p.id}
              />
            )}
          </td>
          <td>
            <Badge
              text={EDITORS[p.supported_editor] || p.supported_editor}
              menu={true}
              data-action='update-editor'
              data-plugin-id={p.id}
              data-editor={p.supported_editor}
            />
          </td>
          <td>{moment(p.created_at).format('DD-MM-YY')}</td>
          <td>
            <IconButton data-action='download-zip' data-plugin-id={p.id} icon='download' label={`Download ${p.name}`} />
            <IconButton data-action='delete' data-plugin-id={p.id} icon='delete' className='delete' label={`Delete ${p.name}`} />
          </td>
        </tr>
      ));
      pagination.show(() => {
        rows = plugins;
        tblBody.el.replaceChildren(...shown);
      });
      return true;
    } catch (err) {
      if (requestSignal.aborted || err?.name === 'AbortError') return false;
      if (hasRows && !outdated) {
        console.error('Failed to load plugins', err);
        pagination.fail(message);
        return false;
      }
      currentPage.value = 1;
      totalPages.value = 0;
      pagination.summary.textContent = '';
      pagination.show(() => {
        tblBody.el.innerHTML = '<tr><td colspan="6" class="error-cell"></td></tr>';
        tblBody.el.querySelector('.error-cell').textContent = err.message || 'Failed to load plugins';
      });
      return false;
    }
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
        loadInsights();
      } catch (err) {
        target.disabled = false;
        alert('ERROR', err.message || err);
      }
      return;
    }

    if (action === 'update-status') {
      e.stopPropagation();
      // Read now, because a refresh can replace the rows while the dialog is open.
      const { name, version, status, status_text, created_at } = rows.find(({ id }) => id === pluginId);
      try {
        const statusValue = await select(`Status of ${name} v${version}`, ['Pending', 'Approved', 'Rejected', 'Deleted']);
        if (!statusValue) return;
        const statusMap = { Pending: 0, Approved: 1, Rejected: 2, Deleted: 3 };
        const newStatus = statusMap[statusValue];
        if (newStatus === status) return;

        const res = await fetch('/api/admin/plugin', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: pluginId, status: newStatus, shown: { version, status_text, created_at } }),
        });
        const data = await res.json();
        // Also after a refusal, because then the row is outdated, such as after an update was approved in another tab.
        fetchPlugins(currentPage.value);
        if (data.error) throw new Error(data.error);
        loadInsights();
      } catch (err) {
        alert('ERROR', err.message || err);
      }
      return;
    }

    if (action === 'update-editor') {
      e.stopPropagation();
      const currentEditor = target.dataset.editor;
      try {
        const label = await select('Change Editor', Object.values(EDITORS));
        const editorValue = Object.keys(EDITORS).find((key) => EDITORS[key] === label);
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
        loadInsights();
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
        loadInsights();
      } catch (err) {
        alert('ERROR', err.message || err);
      }
    }
  };

  const goTo = (page) => {
    if (page < 1 || (totalPages.value > 0 && page > totalPages.value)) return;
    if (totalPages.value < 1) return;
    fetchPlugins(page, true, 'Failed to load plugins. Try again.');
  };

  const root = (
    <div className='admin-plugins'>
      {cards.root}
      <div ref={listRef} className='table-container'>
        <table className='info card-table plugins-table'>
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
                  inputRef={statusRef}
                  options={[
                    { value: '', label: 'Not deleted' },
                    { value: '0', label: 'Pending' },
                    { value: '1', label: 'Approved' },
                    { value: '2', label: 'Rejected' },
                    { value: '3', label: 'Deleted' },
                  ]}
                  onchange={onStatusFilter}
                />
              </th>
              <th>Editor</th>
              <th>
                <Input
                  type='select'
                  name='plugin-sort'
                  label='Sort'
                  options={[
                    { value: '', label: 'Newest' },
                    { value: 'updated', label: 'Updated' },
                    { value: 'downloads', label: 'Downloads' },
                    { value: 'name', label: 'Name' },
                  ]}
                  onchange={onSort}
                />
              </th>
              <th>Actions</th>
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
    label: 'Refresh plugins',
    onRefresh: async () => (await Promise.all([fetchPlugins(currentPage.value, true), loadInsights()])).every(Boolean),
    signal,
  });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;
}

function pluginStat(icon, label, count) {
  return (
    <span title={label}>
      <span className={`icon ${icon}`} aria-hidden='true' /> {Number(count).toLocaleString()}
    </span>
  );
}
