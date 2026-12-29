import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import prompt from 'components/dialogs/prompt';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Button, createPagination, Facts, Notice, Panel, Toolbar } from 'components/ui';
import { emptyState } from 'components/ui/empty';
import Segments from 'components/ui/segments';
import { skeletonPanels } from 'components/ui/skeleton';
import { formatDate, since } from 'lib/relativeTime';
import { STORES } from '../../../shared/proLink';

const EMPTY = {
  pending: ['No requests are waiting', 'Requests to add Pro from the App Store or Google Play to an account appear here with their receipt.'],
  approved: [
    'No linked purchases',
    'Accounts that got Pro through a store purchase appear here, from the app or after a review. You can remove it again.',
  ],
  removed: ['No removed links', 'Purchases that were refunded or that you removed appear here with the reason.'],
  rejected: ['No rejected requests', 'Requests that you rejected appear here with the reason that was sent.'],
};

/**
 * Requests to add Pro that was bought in a store to an account.
 * @param {object} props
 * @param {(count: number) => void} [props.onCount] Called with the number of waiting requests whenever they are loaded
 * @param {AbortSignal} props.signal
 */
export default function ProLinks({ onCount, signal }) {
  let status = 'pending';
  let search = '';
  let requestController;
  let debounceTimer;
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(debounceTimer);
      requestController?.abort();
    },
    { once: true },
  );

  const pagination = createPagination((page) => load(page));
  const list = <div className='panel-list' />;
  const root = (
    <div className='pro-links'>
      <Toolbar>
        <Segments
          label='Show'
          options={[
            ['pending', 'Waiting'],
            ['approved', 'Linked'],
            ['rejected', 'Rejected'],
            ['removed', 'Removed'],
          ]}
          value={status}
          onChange={(value) => {
            status = value;
            list.replaceChildren(skeletonPanels(3));
            // Directly: the refresh button's cooldown would swallow quick changes.
            load(1);
          }}
        />
        <Input type='search' name='pro-link' label='Search' placeholder='Name, email or order ID' autocomplete='off' oninput={onSearch} />
      </Toolbar>
      {/* The pages measure the first element in here. */}
      <div>{list}</div>
      {pagination.root}
    </div>
  );
  list.append(skeletonPanels(3));

  const refresh = createRefreshButton({ label: 'Refresh Pro requests', onRefresh: () => load(), signal });
  root.refreshButton = refresh.button;
  root.help = [
    'The store has confirmed every order here: it is Acode Pro, paid and not refunded, and no other account uses it. It is asked again when you approve. The store doesn’t say who bought it, so compare the receipt.',
    'Approving adds Pro to the account, which turns on settings sync. The person gets an email about your decision, except if you remove a purchase and Pro stays.',
    'The app links its purchases itself, without a review. A purchase belongs to one account. After a refund in the store it is removed, and Pro stays if the account has another one.',
    'Receipts are deleted 30 days after the decision, or as soon as the purchase is removed. The order ID stays, so that it can’t be used again.',
  ];
  refresh.run(false);
  return root;

  function onSearch({ target }) {
    search = target.value.trim();
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => load(1), 500);
  }

  async function load(page = pagination.currentPage.value || 1) {
    if (signal.aborted) return false;
    clearTimeout(debounceTimer);
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    const query = new URLSearchParams({ status, ...(search && { search }) });
    pagination.start(page, `${query}`);
    try {
      const { requests, pages = 1, pending } = await send(`?${query}&page=${page}`, { signal: requestSignal, cache: 'no-store' });
      if (requestSignal.aborted) return false;
      // The last one of a page may have been decided.
      if (pages && page > pages) return load(pages);
      pagination.totalPages.value = pages;
      pagination.currentPage.value = pages ? page : 0;
      const [title, text] = search ? ['Nothing found', 'Search for a part of the name, the email or the order ID.'] : EMPTY[status];
      pagination.show(() =>
        list.replaceChildren(
          ...(requests.length ? requests.map((request) => <RequestPanel request={request} />) : [emptyState({ icon: 'link', title, text })]),
        ),
      );
      onCount?.(pending);
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      // Never leave an outdated list to review.
      pagination.fail();
      list.replaceChildren(Notice({ text: error.message || 'Failed to load the requests', tone: 'bad' }));
      return false;
    }
  }

  function RequestPanel({ request }) {
    const { id, user_id: userId, user_name: name, user_email: email } = request;
    const store = STORES[request.store].label;
    const buttons = [];
    if (request.status === 'pending') {
      buttons.push(
        <Button variant='primary' icon='check_circle' label='Approve' onclick={() => approve(request, buttons)} />,
        <Button variant='danger' icon='clear' label='Reject' onclick={() => reject(request, buttons)} />,
      );
    }
    if (request.status === 'approved') buttons.push(<Button variant='danger' label='Remove Pro' onclick={() => reject(request, buttons)} />);

    return (
      <Panel tagName='article' title={name} href={`/profile/${userId}`} text={`${email} · sent ${since(request.created_at)}`}>
        <Facts
          items={[
            { name: 'Bought on', value: store },
            { name: 'Order ID', value: request.order_id },
            { name: 'Paid', value: formatDate(request.purchased_at), note: 'As the store says' },
            ...(request.decided_at
              ? [
                  {
                    name: 'Decided',
                    value: since(request.decided_at),
                    note: request.decided_by_name ? `By ${request.decided_by_name}` : 'Automatically',
                  },
                ]
              : []),
            ...(request.pro_purchases > 1 ? [{ name: 'Pro purchases', value: request.pro_purchases, note: 'This account paid more than once' }] : []),
            ...(request.reason ? [{ name: 'Reason', value: request.reason }] : []),
          ]}
        />
        <div className='actions'>
          {request.receipt_type && (
            <a className='ui-button ui-button--secondary' href={`/api/admin/pro-links/${id}/receipt`} target='_blank' rel='noreferrer'>
              View receipt
            </a>
          )}
          {buttons}
        </div>
      </Panel>
    );
  }

  async function approve(request, buttons) {
    const message = `${request.user_email} gets Acode Pro for ${STORES[request.store].label} order ${request.order_id}.`;
    if (await confirm('Add Pro to this account?', message, { okLabel: 'Approve' })) await decide(request, { status: 'approved' }, buttons);
  }

  async function reject(request, buttons) {
    const title =
      request.status === 'approved' ? 'Why is this purchase removed? (emailed if Pro is lost)' : 'Why is the request rejected? (sent to the person)';
    const reason = await prompt(title, { type: 'textarea', required: true });
    if (reason?.trim()) await decide(request, { status: request.status === 'approved' ? 'removed' : 'rejected', reason }, buttons);
  }

  async function decide({ id }, body, buttons) {
    for (const button of buttons) button.disabled = true;
    try {
      await send(`/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (error) {
      alert('ERROR', error.message || 'Failed to save the decision');
    }
    // Also after an error, because the request may have been withdrawn or reviewed by someone else.
    await load();
  }
}

async function send(path, options) {
  const res = await fetch(`/api/admin/pro-links${path}`, options);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || `Server error (${res.status})`);
  return data;
}
