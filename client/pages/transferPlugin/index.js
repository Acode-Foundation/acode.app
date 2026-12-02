import './style.scss';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser, hideLoading, showLoading, withRedirect } from 'lib/helpers';

// No 0/O or 1/I/L, so the code can be read back without guessing.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const DELETED_STATUS = 3;
const PAGE_SIZE = 100;
const WAITING_ERROR = 'This plugin already has a transfer request waiting. Cancel it from your profile to send a new one.';

export default async function TransferPlugin() {
  let user;
  let plugins = [];
  try {
    showLoading();
    user = await getLoggedInUser();
    if (user) {
      const [own, waiting] = await Promise.all([loadOwnPlugins(user.id), loadWaitingPluginIds()]);
      plugins = own.filter((plugin) => plugin.status !== DELETED_STATUS).map((plugin) => ({ ...plugin, waiting: waiting.has(plugin.id) }));
    }
  } catch (error) {
    return (
      <section id='transfer-plugin'>
        <p className='error'>{error.message}</p>
      </section>
    );
  } finally {
    hideLoading();
  }

  if (!user) {
    window.location.href = withRedirect('/login', '/transfer-plugin');
    return null;
  }

  if (!plugins.length) {
    return (
      <section id='transfer-plugin'>
        <div className='transfer-card'>
          <div className='card-head'>
            <h1>Transfer plugin ownership</h1>
            <p>You don’t own any plugins to transfer.</p>
          </div>
          <a href='/profile'>Back to profile</a>
        </div>
      </section>
    );
  }

  const error = Reactive('');
  const pluginInput = Ref();
  const emailInput = Ref();
  const agreeInput = Ref();
  const codeInput = Ref();
  /** @type {{id: string, name: string} | null} */
  let selectedPlugin = null;
  const submitButton = Ref();
  const codeDisplay = Ref();
  let code = generateCode();

  codeInput.onref = () => {
    const field = codeInput.el;
    field.autocapitalize = 'characters';
    field.spellcheck = false;
    field.onpaste = (e) => e.preventDefault();
    field.ondrop = (e) => e.preventDefault();
  };

  return (
    <section id='transfer-plugin'>
      <div className='transfer-card'>
        <div className='card-head card-head--danger'>
          <h1>
            <span className='icon warning' aria-hidden='true' /> Transfer plugin ownership
          </h1>
          <p>
            Ask another Acode account to take over one of your plugins. Once they accept,{' '}
            <strong>the transfer is permanent and cannot be undone.</strong>
          </p>
        </div>

        <Input
          inputRef={pluginInput}
          type='select'
          name='plugin'
          label='Plugin'
          placeholder='Select a plugin'
          options={plugins.map((plugin) => ({
            value: plugin.id,
            label: `${plugin.name} (${plugin.id})${plugin.waiting ? ' · transfer request waiting' : ''}`,
          }))}
          onchange={onPluginChange}
          required
        />

        <Input
          inputRef={emailInput}
          type='email'
          name='email'
          label='New owner’s email'
          placeholder='owner@example.com'
          autocomplete='off'
          oninput={validate}
          required
        />
        <small className='hint'>
          The new owner must already have an Acode account with this email. They get an email and a notice on their profile, and the plugin moves only
          when they accept, within 7 days.
        </small>

        <section className='agreement' aria-label='Plugin transfer agreement'>
          <h2>Plugin Ownership Transfer Agreement</h2>
          <p>By requesting this transfer, you (the “Current Owner”) agree that:</p>
          <ol>
            <li>
              The transfer happens when the new owner accepts the request. Until then you still own the plugin and may cancel the request from your
              profile. If they do not accept within 7 days, the request expires.
            </li>
            <li>
              Once accepted, all ownership and control of the plugin on Acode, including its listing, updates, pricing, and settings, pass to the new
              owner.
            </li>
            <li>You will no longer be able to publish updates, edit, unpublish, or manage the plugin.</li>
            <li>
              Earnings from sales and downloads after the new owner accepts go to them. Earnings from before that, including earlier days of the same
              month, stay with you.
            </li>
            <li>Existing users, downloads, reviews, and purchases of the plugin stay with the plugin.</li>
            <li>
              Once accepted, the transfer is final. Acode cannot reverse or cancel it, and there is nothing that can be done to restore your
              ownership. Only the new owner may choose to transfer it back.
            </li>
            <li>You have the right to transfer this plugin, and the new owner is someone you trust with it.</li>
          </ol>
        </section>

        <Input
          inputRef={agreeInput}
          type='checkbox'
          name='agree-transfer'
          label='I have read and agree to the Plugin Ownership Transfer Agreement, and I understand the transfer is permanent once accepted.'
          onchange={validate}
        />

        <div className='field'>
          <span>Type the code below to confirm</span>
          <div className='code' ref={codeDisplay}>
            {code}
          </div>
          <Input
            inputRef={codeInput}
            type='text'
            name='confirmation-code'
            label='Confirmation code'
            placeholder='Type the code shown above'
            autocomplete='off'
            maxlength={CODE_LENGTH}
            oninput={validate}
          />
        </div>

        <p className='error' role='alert'>
          {error}
        </p>

        <button type='button' className='danger' ref={submitButton} disabled onclick={transfer}>
          Send transfer request
        </button>
        <a className='cancel' href='/profile'>
          Cancel
        </a>
      </div>
    </section>
  );

  function validate() {
    error.value = selectedPlugin?.waiting ? WAITING_ERROR : '';
    submitButton.el.disabled = !isReady();
  }

  function isReady() {
    return (
      Boolean(selectedPlugin) &&
      !selectedPlugin.waiting &&
      emailInput.el.checkValidity() &&
      Boolean(emailInput.el.value.trim()) &&
      agreeInput.el.checked &&
      codeInput.el.value.trim().toUpperCase() === code
    );
  }

  function onPluginChange() {
    selectedPlugin = plugins.find((plugin) => plugin.id === pluginInput.el.value) || null;
    validate();
  }

  function resetCode() {
    code = generateCode();
    codeDisplay.el.textContent = code;
    codeInput.el.value = '';
    validate();
  }

  async function transfer() {
    if (!isReady()) return;
    const plugin = selectedPlugin;
    const email = emailInput.el.value.trim();
    submitButton.el.disabled = true;
    try {
      const first = await confirm(
        'Transfer plugin?',
        `Ask ${email} to take over “${plugin.name}”? When they accept, you will lose all rights to this plugin.`,
        { okLabel: 'Continue' },
      );
      if (!first) return;
      const second = await confirm(
        'This cannot be undone',
        `Are you absolutely sure? As soon as ${email} accepts, “${plugin.name}” belongs to them and the transfer cannot be reversed.`,
        { okLabel: 'Send request' },
      );
      if (!second) return;

      showLoading();
      const res = await fetch(`/api/plugin/${encodeURIComponent(plugin.id)}/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, agreed: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Unable to send the transfer request.');
      hideLoading();
      // The profile shows the request as waiting, with a way to cancel it.
      window.location.replace('/profile');
    } catch (failure) {
      hideLoading();
      // A fresh code first: resetting validates, which would clear the message.
      resetCode();
      error.value = failure.message;
    } finally {
      if (submitButton.el.isConnected) submitButton.el.disabled = !isReady();
    }
  }
}

function generateCode() {
  const values = crypto.getRandomValues(new Uint32Array(CODE_LENGTH));
  return Array.from(values, (value) => CODE_CHARS[value % CODE_CHARS.length]).join('');
}

/**
 * Every plugin of the user, one page at a time, so authors with many plugins can pick any of them.
 * @param {number} userId
 */
async function loadOwnPlugins(userId) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const res = await fetch(`/api/plugin?user=${encodeURIComponent(userId)}&page=${page}&limit=${PAGE_SIZE}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Unable to load your plugins.');
    const rows = Array.isArray(data) ? data : [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) return all;
  }
}

/** Plugins the user already asked someone to take over, so they can't start a second request. */
async function loadWaitingPluginIds() {
  const res = await fetch('/api/plugin/transfer-requests');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Unable to load your transfer requests.');
  return new Set((Array.isArray(data.outgoing) ? data.outgoing : []).map((request) => request.plugin_id));
}
