import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import prompt from 'components/dialogs/prompt';
import createRefreshButton from 'components/refreshButton';
import { Button, Facts, Notice, Panel, Toolbar } from 'components/ui';
import { emptyState } from 'components/ui/empty';
import Segments from 'components/ui/segments';
import { skeletonPanels } from 'components/ui/skeleton';
import { formatDate, since } from 'lib/relativeTime';
import { STORES } from '../../../shared/proLink';

const EMPTY = {
  pending: ['No requests are waiting', 'Requests to add Pro from the App Store or Google Play to an account appear here with their receipt.'],
  approved: ['No approved requests', 'Accounts that got Pro through a store purchase appear here. You can remove it again, such as after a refund.'],
  removed: ['No removed links', 'Accounts that you took Pro from again appear here with the reason that was sent.'],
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
  let requestController;
  signal.addEventListener('abort', () => requestController?.abort(), { once: true });

  const list = <div className='panel-list' />;
  const root = (
    <div className='pro-links'>
      <Toolbar>
        <Segments
          label='Show'
          options={[
            ['pending', 'Waiting'],
            ['approved', 'Approved'],
            ['rejected', 'Rejected'],
            ['removed', 'Removed'],
          ]}
          value={status}
          onChange={(value) => {
            status = value;
            list.replaceChildren(skeletonPanels(3));
            // Directly: the refresh button's cooldown would swallow quick changes.
            load();
          }}
        />
      </Toolbar>
      {list}
    </div>
  );
  list.append(skeletonPanels(3));

  const refresh = createRefreshButton({ label: 'Refresh Pro requests', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'The store has confirmed every order here: it is Acode Pro, paid and not refunded, and no other account uses it. It is asked again when you approve. The store doesn’t say who bought it, so compare the receipt.',
    'Approving adds Pro to the account, which turns on settings sync. The person gets an email about every decision.',
    'Receipts are deleted 30 days after the decision. The order ID stays, so that it can’t be used again.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    try {
      const { requests, pending } = await send(`?status=${status}`, { signal: requestSignal, cache: 'no-store' });
      if (requestSignal.aborted) return false;
      const [title, text] = EMPTY[status];
      list.replaceChildren(
        ...(requests.length ? requests.map((request) => <RequestPanel request={request} />) : [emptyState({ icon: 'link', title, text })]),
      );
      onCount?.(pending);
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      // Never leave an outdated list to review.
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
              ? [{ name: 'Reviewed', value: since(request.decided_at), note: `By ${request.decided_by_name || 'an admin'}` }]
              : []),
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
    const title = request.status === 'approved' ? 'Why is Pro removed? (sent to the person)' : 'Why is the request rejected? (sent to the person)';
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
