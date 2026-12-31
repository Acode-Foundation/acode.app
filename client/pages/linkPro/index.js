import './style.scss';
import AjaxForm from 'components/ajaxForm';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import { Button, Facts, Notice } from 'components/ui';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser, hideLoading, loadingEnd, loadingStart, showLoading, withRedirect } from 'lib/helpers';
import { since } from 'lib/relativeTime';
import { MAX_RECEIPT_MB, RECEIPT_TYPES, STORES } from '../../../shared/proLink';

const SUBMIT = 'Send request';

/** Asks to add Pro that was bought in a store to the signed-in account. An admin reviews it, see `pages/admin/proLinks.js`. */
export default async function LinkPro() {
  let user;
  let request;
  try {
    showLoading();
    user = await getLoggedInUser({ force: true });
    if (user) ({ request } = await send('GET'));
  } catch (error) {
    return (
      <section id='link-pro'>
        <p className='error'>{error.message}</p>
      </section>
    );
  } finally {
    hideLoading();
  }

  if (!user) {
    window.location.href = withRedirect('/login', '/link-pro');
    return null;
  }

  const content = <div className='link-pro-content ui' />;
  render();

  return (
    <section id='link-pro'>
      <div className='link-pro-card'>
        <div className='card-head'>
          <h1>Link Acode Pro</h1>
          <p>Add Pro from the App Store or Google Play to your Acode account.</p>
        </div>
        {content}
      </div>
    </section>
  );

  function render() {
    const waiting = request?.status === 'pending' ? [<Waiting />] : [];
    // The app can have linked another purchase meanwhile.
    if (user.acode_pro) content.replaceChildren(<Notice tone='good' text={`Acode Pro is on your account, ${user.email}.`} />, ...waiting);
    else if (waiting.length) content.replaceChildren(...waiting);
    else content.replaceChildren(...(request ? [<Refused />] : []), <RequestForm />);
  }

  function Waiting() {
    const withdrawButton = <Button label='Withdraw request' onclick={() => withdraw(withdrawButton)} />;
    return (
      <div className='link-pro-waiting'>
        <Notice tone='info' text={`Your request is waiting for a review. We’ll email ${user.email} after the review.`} />
        <Facts
          items={[
            { name: 'Bought on', value: STORES[request.store].label },
            { name: 'Order ID', value: request.orderId },
            { name: 'Sent', value: since(request.createdAt) },
          ]}
        />
        {withdrawButton}
      </div>
    );
  }

  /** Rejected, or removed after it was linked. */
  function Refused() {
    const outcome =
      request.status === 'removed' ? `Order ${request.orderId} is no longer linked to your account.` : `We couldn’t link order ${request.orderId}.`;
    return <Notice tone='bad' text={`${outcome} ${request.reason || ''}`.trim()} />;
  }

  function RequestForm() {
    const errorText = Reactive('');
    const orderHint = Reactive('Choose the store first.');
    const orderInput = Ref();
    const receiptInput = Ref();
    receiptInput.onref = () => {
      receiptInput.el.accept = RECEIPT_TYPES.join();
    };
    const clearError = () => {
      errorText.value = '';
    };

    return (
      <AjaxForm
        method='POST'
        action='/api/pro-link'
        autofill={false}
        onbeforesubmit={checkReceipt}
        onloadend={(data) => {
          ({ request } = data);
          render();
        }}
        onerror={(error) => {
          errorText.value = error.message;
        }}
        loading={(form) => loadingStart(form, errorText)}
        loadingEnd={(form) => loadingEnd(form, SUBMIT)}
      >
        <p className='hint'>
          Pro will be added to <strong>{user.email}</strong>. If that isn’t the account you use in the app, sign in to the other one first.
        </p>

        <Input
          type='select'
          name='store'
          label='Where you bought Pro'
          placeholder='Select a store'
          options={Object.entries(STORES).map(([value, { label }]) => ({ value, label }))}
          onchange={onStoreChange}
          required={true}
        />

        <Input
          inputRef={orderInput}
          type='text'
          name='orderId'
          label='Order ID'
          autocomplete='off'
          maxlength={40}
          placeholder='As written on the receipt'
          oninput={clearError}
          required={true}
        />
        <small className='hint'>{orderHint}</small>

        <Input
          inputRef={receiptInput}
          type='file'
          name='receipt'
          label='Receipt: choose a file or drop it here'
          onchange={clearError}
          required={true}
        />
        <small className='hint'>
          A screenshot or PDF of the receipt that shows the order ID and the date, up to {MAX_RECEIPT_MB} MB. You can cover your address and card.
          Only our admins see it, and it’s deleted at most 30 days after the review.
        </small>

        <p className='error' role='alert'>
          {errorText}
        </p>
        <button type='submit'>{SUBMIT}</button>
      </AjaxForm>
    );

    function onStoreChange({ target }) {
      clearError();
      const { example, where } = STORES[target.value];
      orderInput.el.placeholder = `e.g. ${example}`;
      orderHint.value = `${where} It looks like ${example}.`;
    }

    // Before the upload, because a phone can take a while to send a large file that is refused then.
    function checkReceipt() {
      const [file] = receiptInput.el.files;
      if (!file) throw new Error('Please attach your receipt.');
      if (file.size > MAX_RECEIPT_MB * 1024 * 1024) throw new Error(`The receipt can have up to ${MAX_RECEIPT_MB} MB.`);
    }
  }

  async function withdraw(button) {
    if (!(await confirm('Withdraw request?', 'Your receipt is deleted. You can send a new request afterwards.', { okLabel: 'Withdraw' }))) return;
    button.disabled = true;
    try {
      ({ request } = await send('DELETE'));
      render();
    } catch (error) {
      alert('ERROR', error.message);
      button.disabled = false;
    }
  }
}

async function send(method) {
  const res = await fetch('/api/pro-link', { method, headers: { 'X-Requested-With': 'fetch' }, cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Unable to load your request. Please try again.');
  return data;
}
