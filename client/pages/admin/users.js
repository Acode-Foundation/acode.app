import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Badge, createPagination, IconButton, Toolbar } from 'components/ui';
import createBoard, { barList, countRows } from 'components/ui/board';
import Card from 'components/ui/card';
import Segments from 'components/ui/segments';
import { BOARDS, skeletonRows } from 'components/ui/skeleton';
import Ref from 'html-tag-js/ref';
import moment from 'moment';
import listInsights, { showList } from './listInsights';
import createUserGrowth from './userGrowth';

const FILTERS = [
  ['all', 'All'],
  ['pro', 'Pro'],
  ['developers', 'Developers'],
  ['verified', 'Verified'],
];

export default function Users({ signal }) {
  const pagination = createPagination((page) => goTo(page));
  const { currentPage, totalPages } = pagination;
  const limit = 10;
  const ref = Ref();
  let requestController;
  let debounceTimer;
  let name = '';
  let email = '';
  let filter = 'all';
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

  const cards = createBoard({ signal, skeleton: BOARDS.users });
  const details = createBoard({ signal, skeleton: { panels: [4] } });
  const userGrowth = createUserGrowth({ board: () => cards, days: 365 });
  const filters = <Segments label='Show' options={FILTERS} value={filter} onChange={setFilter} />;
  const loadInsights = listInsights({ section: 'users', boards: [cards, details], render: renderInsights, signal });
  let insights;

  const root = (
    <div className='users'>
      {cards.root}
      <Toolbar>{filters}</Toolbar>
      <div className='table-container'>
        <table className='info card-table users-table'>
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
      {pagination.root}
      {details.root}
    </div>
  );

  const refresh = createRefreshButton({
    label: 'Refresh users',
    onRefresh: async () => (await Promise.all([goTo(currentPage.value), loadInsights()])).every(Boolean),
    signal,
  });
  root.refreshButton = refresh.button;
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
    cards.update([
      filterCard('all', { title: 'All users', value: data.total, icon: 'person', note: `${data.today.toLocaleString()} today` }),
      { id: 'week', node: <Card title='New, 7 days' value={data.week.count} trend={data.week} icon='person' /> },
      { id: 'month', node: <Card title='New, 30 days' value={data.month.count} trend={data.month} icon='person' /> },
      { id: 'signedIn', node: <Card title='Signed in, 30 days' value={data.signedIn} icon='login' /> },
      filterCard('pro', { title: 'Pro', value: data.pro, icon: 'star' }),
      filterCard('developers', { title: 'Developers', value: data.developers, icon: 'code-fork', note: `${data.verified} verified` }),
      userGrowth(data.growth),
    ]);
    details.update([{ id: 'signIn', wide: true, node: barList({ title: 'Sign-in methods', rows: countRows(data.signIn) }) }]);
  }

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

    if (!ref.el.childElementCount) ref.append(...skeletonRows({ columns: 5 }));

    let apiUrl = `/api/admin/users?page=${page}&limit=${limit}`;

    if (name) {
      apiUrl += `&name=${encodeURIComponent(name)}`;
    }
    if (email) {
      apiUrl += `&email=${encodeURIComponent(email)}`;
    }

    if (filter !== 'all') apiUrl += `&filter=${filter}`;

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
            <td>
              {user.name}
              {Boolean(user.acode_pro) && <Badge className='user-tag' tone='warning' text='Pro' />}
              {Boolean(user.verified) && <span className='icon verified user-verified' title='Verified' />}
            </td>
            <td>{user.email}</td>
            <td>{moment(user.created_at).format('DD-MM-YY')}</td>
            <td style={{ textAlign: 'center' }}>
              <IconButton data-action='delete' data-user-id={user.id} icon='delete' className='delete' label={`Delete ${user.name}`} />
            </td>
          </tr>
        )),
      );
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      for (const row of ref.el.querySelectorAll('.skeleton-row, [data-load-error]')) row.remove();
      ref.append(
        <tr data-load-error>
          <td colSpan='5' className='error-cell' role='alert'>
            Failed to load users. Refresh to try again.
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
      if (await deleteUser(userId)) app.get(`#user-${userId}`)?.remove();
    }
  }
}

/**
 * Delete user
 * @param {string} id
 * @returns {Promise<boolean>} Whether the user was deleted
 */
async function deleteUser(id) {
  try {
    const res = await fetch(`/api/admin/user/${id}`, { method: 'DELETE' });
    const json = await res.json();
    if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
    alert('Success', 'User deleted successfully');
    return true;
  } catch (error) {
    alert('ERROR', error.message || 'Failed to delete user');
    return false;
  }
}
