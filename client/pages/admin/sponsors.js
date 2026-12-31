import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import createRefreshButton from 'components/refreshButton';
import { Badge, createPagination, IconButton, Toolbar } from 'components/ui';
import createBoard, { barList } from 'components/ui/board';
import Card from 'components/ui/card';
import { monthlyAmountsConfig } from 'components/ui/charts';
import Segments from 'components/ui/segments';
import { BOARDS, skeletonRows } from 'components/ui/skeleton';
import Ref from 'html-tag-js/ref';
import { formatRupees } from 'lib/formatNumber';
import moment from 'moment';
import listInsights, { showList } from './listInsights';

const FILTERS = [
  ['', 'All'],
  ['active', 'Active'],
  ['expired', 'Expired'],
  ['paid', 'Paid'],
  ['pending', 'Not paid'],
  ['canceled', 'Canceled'],
];
const capitalize = (text) => text[0].toUpperCase() + text.slice(1);

export default function Sponsors({ signal }) {
  const pagination = createPagination((page) => goTo(page));
  const { currentPage, totalPages } = pagination;
  const limit = 10;
  const ref = Ref();
  let requestController;
  /** The query of the rows that are shown. */
  let shownQuery;
  /** Whether they are from before a change, or for another filter, so that they can't stay after a failed request. */
  let outdated = false;
  signal.addEventListener('abort', () => requestController?.abort(), { once: true });

  let filter = '';
  let insights;
  const cards = createBoard({ signal, skeleton: BOARDS.sponsors });
  const details = createBoard({ signal, skeleton: [{ charts: 1 }, { panels: [6, 3] }] });
  const filters = <Segments label='Show' options={FILTERS} value={filter} onChange={setFilter} />;
  const loadInsights = listInsights({ section: 'sponsors', boards: [cards, details], render: renderInsights, signal });

  const root = (
    <div className='sponsors'>
      {cards.root}
      <Toolbar>{filters}</Toolbar>
      <div className='table-container'>
        <table className='info card-table sponsors-table'>
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Tier</th>
              <th>Email</th>
              <th>Status</th>
              <th>Reason</th>
              <th>Created</th>
              <th>Expires</th>
              <th>Amount</th>
              <th>Delete</th>
            </tr>
          </thead>
          <tbody on:click={sponsorClickHandler} ref={ref} />
        </table>
      </div>
      {pagination.root}
      {details.root}
    </div>
  );

  const refresh = createRefreshButton({
    label: 'Refresh sponsors',
    onRefresh: async () => (await Promise.all([goTo(currentPage.value), loadInsights()])).every(Boolean),
    signal,
  });
  root.refreshButton = refresh.button;
  root.help = [
    'Revenue is what sponsors paid, before store fees. Refunded and canceled sponsorships are left out.',
    'Purchases in the apps are stored without an amount, so they are counted at the price of their tier in INR and marked with ≈.',
  ];
  refresh.run(false);
  return root;

  function setFilter(value) {
    filter = value;
    if (insights) renderInsights(insights);
    goTo(1);
  }

  function openFilter(value) {
    filters.select(value);
    setFilter(value);
    showList(filters);
  }

  function renderInsights(data) {
    insights = data;
    const filterCard = (id, props) => ({ id, node: <Card {...props} pressed={filter === id} onclick={() => openFilter(id)} /> });
    const shares = (rows) =>
      rows.map(({ name, count, amount }) => ({ name, value: amount, text: formatRupees(amount), note: `${count} sponsor${count === 1 ? '' : 's'}` }));
    cards.update([
      filterCard('active', { title: 'Active', value: data.active, icon: 'favorite', note: `${data.expiring} ending within 7 days` }),
      filterCard('expired', { title: 'Expired', value: data.expired, icon: 'hourglass_bottom' }),
      filterCard('paid', { title: 'All time', value: data.total, icon: 'done_all', note: `${data.people} people, ${data.returning} came back` }),
      {
        id: 'revenue',
        node: (
          <Card
            title='Total revenue'
            value={data.revenue}
            currency={true}
            icon='attach_money'
            note={data.estimated ? `≈ ${formatRupees(data.estimated)} estimated` : undefined}
          />
        ),
      },
      { id: 'month', node: <Card title='Revenue, 30 days' value={data.month.count} trend={data.month} currency={true} icon='attach_money' /> },
      {
        id: 'average',
        node: <Card title='Average sponsorship' value={data.total ? data.revenue / data.total : 0} currency={true} icon='account_balance' />,
      },
      filterCard('pending', { title: 'Not paid', value: data.pending, icon: 'hourglass_empty' }),
      filterCard('canceled', { title: 'Canceled', value: data.canceled, icon: 'clear' }),
    ]);
    details.update([
      {
        id: 'monthly',
        wide: true,
        chart: {
          title: 'Revenue per month',
          config: () => monthlyAmountsConfig(data.monthly, [{ key: 'sponsors', label: 'Sponsors', color: '#c98500' }]),
        },
      },
      {
        id: 'tiers',
        node: barList({ title: 'Revenue by tier', rows: shares(data.tiers.map((tier) => ({ ...tier, name: capitalize(tier.name) }))) }),
      },
      { id: 'stores', node: barList({ title: 'Bought in', rows: shares(data.stores) }) },
    ]);
  }

  async function goTo(page, { changed = false } = {}) {
    if (signal.aborted) return false;
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    if (page < 1) {
      page = 1;
    } else if (totalPages.value > 0 && page > totalPages.value) {
      page = totalPages.value;
    }

    if (!ref.el.childElementCount) ref.append(...skeletonRows({ columns: 10 }));

    const query = filter && `&status=${filter}`;
    if (changed || query !== shownQuery) outdated = true;
    pagination.start(page, query);

    try {
      const res = await fetch(`/api/admin/sponsors?page=${page}&limit=${limit}${query}`, { signal: requestSignal });
      if (!res.ok) throw new Error('Failed to load sponsors');
      const { sponsors, pages } = await res.json();
      if (requestSignal.aborted) return false;
      if (!Array.isArray(sponsors)) throw new Error('Invalid sponsor response');
      const pageCount = pages || 0;
      if (pageCount > 0 && page > pageCount) return goTo(pageCount, { changed });
      totalPages.value = pageCount;
      shownQuery = query;
      outdated = false;

      if (pageCount === 0) {
        currentPage.value = 0;
        pagination.show(() => {
          ref.innerHTML = '<tr><td colspan="10" class="empty-cell">No sponsors here yet</td></tr>';
        });
        return true;
      }

      currentPage.value = page;
      const rows = sponsors.map((s) => {
        const expired = s.status === 0 && s.expires_at && new Date(s.expires_at) < new Date();
        let status = { text: 'Pending', tone: 'warning' };
        if (s.test) {
          status = { text: 'Test' };
        } else if (expired) {
          status = { text: 'Expired', tone: 'bad' };
        } else if (s.status === 0 && s.expires_at) {
          status = { text: 'Active', tone: 'good' };
        } else if (s.status === 1) {
          status = { text: 'Canceled' };
        }
        return (
          <tr id={`sponsor-${s.id}`}>
            <td>{s.id}</td>
            <td>{s.name}</td>
            <td>{s.tier}</td>
            <td>{s.email}</td>
            <td>
              <Badge {...status} />
            </td>
            <td className={s.reason ? '' : 'no-value'}>
              {s.reason === 'APPLE_REFUND_OR_REVOCATION' ? 'Refunded or revoked by Apple' : s.reason || '—'}
            </td>
            <td>{moment(s.created_at).format('DD-MM-YY')}</td>
            <td>{s.expires_at ? moment(s.expires_at).format('DD-MM-YY') : '—'}</td>
            <td className='amount-cell'>{s.amount ? `${s.estimated ? '≈ ' : ''}${formatRupees(s.amount)}` : '—'}</td>
            <td style={{ textAlign: 'center' }}>
              <IconButton data-action='delete' data-sponsor-id={s.id} icon='delete' className='delete' label={`Delete ${s.name}`} />
            </td>
          </tr>
        );
      });
      pagination.show(() => ref.el.replaceChildren(...rows));
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      const message = 'Failed to load sponsors. Refresh to try again.';
      if (outdated) {
        currentPage.value = page;
        totalPages.value = 0;
        pagination.show(() => {
          ref.innerHTML = `<tr><td colspan="10" class="empty-cell">${message}</td></tr>`;
        });
      } else pagination.fail(message);
      console.error('Failed to load sponsors', error);
      return false;
    }
  }

  async function sponsorClickHandler(e) {
    const { action, sponsorId } = e.target.dataset;
    if (action === 'delete') {
      const confirmation = await confirm(
        'WARNING',
        'Delete this sponsor? The payment is not refunded, and is no longer counted in the statistics of this tab.',
      );
      if (confirmation) {
        try {
          const res = await fetch(`/api/sponsors/${sponsorId}`, { method: 'DELETE' });
          if (!res.ok) throw new Error('Delete failed');
          goTo(currentPage.value, { changed: true });
          loadInsights();
        } catch {
          alert('Error', 'Failed to delete sponsor');
        }
      }
    }
  }
}
