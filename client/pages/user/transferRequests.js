import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Ref from 'html-tag-js/ref';
import { scrollBehavior } from 'lib/efficiency';
import { hideLoading, showLoading } from 'lib/helpers';

/**
 * Plugin transfers waiting on the signed-in user: ones sent to them, which they accept or decline, and
 * ones they sent, which they can cancel. Renders nothing when there are none.
 * @param {object} props
 * @param {string|null} [props.highlight] id of the request the email linked to
 */
export default function TransferRequests({ highlight }) {
  const root = Ref();
  load();
  return <div ref={root} className='transfer-requests' hidden />;

  async function load() {
    let data;
    try {
      const res = await fetch('/api/plugin/transfer-requests');
      data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to load transfer requests.');
    } catch (error) {
      // Nothing to show, but leave a trace for support: a waiting transfer would otherwise be invisible.
      console.error('Unable to load plugin transfer requests:', error);
      return;
    }

    const incoming = Array.isArray(data.incoming) ? data.incoming : [];
    const outgoing = Array.isArray(data.outgoing) ? data.outgoing : [];
    if (highlight) {
      forgetHighlight();
      if (!incoming.some((request) => String(request.id) === highlight)) {
        alert('Transfer request', 'This transfer request was not sent to this account, or it is no longer waiting for an answer.');
      }
    }
    if (!incoming.length && !outgoing.length) return;

    root.el.replaceChildren(
      <div className={`panel transfer-requests-card${incoming.length ? ' has-incoming' : ''}`}>
        <div className='card-head'>
          <h2>
            <span className='icon published_with_changes' aria-hidden='true' /> Plugin transfers
          </h2>
          <p>
            {incoming.length
              ? 'Someone wants to give you a plugin. Accept only if you know them and expected it.'
              : 'Requests you sent. The plugin stays yours until the new owner accepts.'}
          </p>
        </div>
        <ul>
          {incoming.map((request) => (
            <IncomingRequest request={request} />
          ))}
          {outgoing.map((request) => (
            <OutgoingRequest request={request} />
          ))}
        </ul>
      </div>,
    );
    root.el.hidden = false;
    root.el.querySelector('.is-highlighted')?.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
  }

  function IncomingRequest({ request }) {
    const name = request.plugin_name || request.plugin_id;
    const from = request.from_name || 'Another developer';
    return (
      <li className={`transfer-request${String(request.id) === highlight ? ' is-highlighted' : ''}`}>
        <div className='transfer-request-text'>
          <strong>
            {from} wants to transfer <PluginLink request={request} /> to you
          </strong>
          <small>You would own its listing, updates and future earnings. Expires {formatDate(request.expires_at)}.</small>
        </div>
        <div className='transfer-request-actions'>
          <button
            type='button'
            className='action action--small'
            onclick={(e) =>
              answer(e.currentTarget, request, 'decline', 'Decline transfer?', `“${name}” stays with ${from}.`, 'Decline', 'Transfer declined')
            }
          >
            Decline
          </button>
          <button
            type='button'
            className='action action--small action--primary'
            onclick={(e) =>
              answer(
                e.currentTarget,
                request,
                'accept',
                'Accept plugin transfer?',
                `You will become the owner of “${name}”, responsible for its updates, listing and support. Accept only if you know ${from} and expected this.`,
                'Accept transfer',
                'Transfer accepted',
              )
            }
          >
            Accept
          </button>
        </div>
      </li>
    );
  }

  function OutgoingRequest({ request }) {
    const name = request.plugin_name || request.plugin_id;
    const to = request.to_name ? `${request.to_name} (${request.to_email})` : request.to_email;
    return (
      <li className='transfer-request transfer-request--outgoing'>
        <div className='transfer-request-text'>
          <strong>
            Waiting for {to} to accept <PluginLink request={request} />
          </strong>
          <small>You still own it. The request expires {formatDate(request.expires_at)}.</small>
        </div>
        <div className='transfer-request-actions'>
          <button
            type='button'
            className='action action--small'
            onclick={(e) =>
              answer(
                e.currentTarget,
                request,
                'cancel',
                'Cancel transfer request?',
                `${to} will no longer be able to accept “${name}”.`,
                'Cancel request',
                'Request cancelled',
              )
            }
          >
            Cancel request
          </button>
        </div>
      </li>
    );
  }

  /**
   * @param {HTMLButtonElement} button
   * @param {object} request
   * @param {'accept'|'decline'|'cancel'} action
   */
  async function answer(button, request, action, title, message, okLabel, doneTitle) {
    if (!(await confirm(title, message, { okLabel }))) return;
    const buttons = button.closest('.transfer-request').querySelectorAll('button');
    for (const each of buttons) each.disabled = true;
    showLoading();
    try {
      const res = await fetch(`/api/plugin/transfer-requests/${encodeURIComponent(request.id)}/${action}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Unable to update the transfer request.');
      hideLoading();
      const done = () => window.location.replace(action === 'accept' ? '/profile?tab=plugins' : '/profile');
      if (action === 'accept') {
        alert(doneTitle, `You are now the owner of “${request.plugin_name || request.plugin_id}”.`, done, false, { variant: 'success' });
      } else {
        done();
      }
    } catch (error) {
      hideLoading();
      for (const each of buttons) each.disabled = false;
      alert('Error', error.message);
    }
  }
}

function PluginLink({ request }) {
  return <a href={`/plugin/${encodeURIComponent(request.plugin_id)}`}>{request.plugin_name || request.plugin_id}</a>;
}

/** Stored as UTC `YYYY-MM-DD HH:MM:SS`. */
function formatDate(value) {
  const date = new Date(`${String(value).replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? 'soon' : `on ${date.toLocaleDateString(undefined, { dateStyle: 'medium' })}`;
}

function forgetHighlight() {
  const url = new URL(window.location.href);
  url.searchParams.delete('transfer');
  history.replaceState(history.state, document.title, `${url.pathname}${url.search}${url.hash}`);
}
