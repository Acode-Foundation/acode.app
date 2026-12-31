import alert from 'components/dialogs/alert';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Button, Facts, Panel, Toggle } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { BOARDS } from 'components/ui/skeleton';
import Ref from 'html-tag-js/ref';
import { formatRupees } from 'lib/formatNumber';

const developers = (count) => `${count} developer${count === 1 ? '' : 's'}`;

export default function AppSettings({ signal }) {
  const cards = createBoard({ signal, skeleton: BOARDS.settings });
  let insightsLoaded = false;
  const price = createNumberSetting({
    key: 'acode_pro_price',
    id: 'admin-pro-price',
    icon: 'star',
    title: 'Acode Pro price',
    text: 'What Pro costs on the website. Other currencies are converted from it. The prices in the app stores are set there.',
    label: 'Price (INR)',
    placeholder: '370',
    check: (value) => (value > 0 ? '' : 'Enter a price above 0'),
  });
  const threshold = createNumberSetting({
    key: 'payment_threshold',
    id: 'admin-payment-threshold',
    icon: 'account_balance',
    title: 'Minimum payout',
    text: 'Developers are paid once their balance reaches this amount.',
    label: 'Amount (INR)',
    placeholder: '15000',
    check: (value) => (value > 0 && Number.isInteger(value) ? '' : 'Enter a whole number above 0'),
  });
  const paypal = <Toggle label='PayPal payouts' disabled={true} onchange={onPayPalToggle} />;
  const paypalStatus = <span className='setting-status' role='status' />;
  const paypalNote = <p className='panel-note' />;
  const system = <Panel title='Server' icon='settings' />;
  const root = (
    <div className='settings'>
      {cards.root}
      <div className='app-settings'>
        {price.root}
        {threshold.root}
        <Panel title='PayPal payouts' icon='payment' text='When off, payouts to PayPal are held.' controls={paypal}>
          {paypalNote}
          {paypalStatus}
        </Panel>
        {system}
      </div>
    </div>
  );
  const refresh = createRefreshButton({ label: 'Refresh settings', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function load() {
    const results = await Promise.allSettled([loadConfig(), loadInsights()]);
    for (const { reason } of results) if (reason && !signal.aborted) console.error('Failed to load settings', reason);
    return !signal.aborted && results.every(({ status }) => status === 'fulfilled');
  }

  async function getJson(url) {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return res.json();
  }

  async function loadConfig() {
    try {
      const config = await getJson('/api/admin/config');
      price.show(config.acode_pro_price);
      threshold.show(config.payment_threshold);
      if (config.paypal_payouts_enabled !== undefined) {
        paypal.checked = config.paypal_payouts_enabled === '1';
        paypal.disabled = false;
      }
      paypalStatus.textContent = '';
    } catch (error) {
      for (const status of [price.status, threshold.status, paypalStatus]) status.textContent = 'Failed to load. Refresh to try again.';
      throw error;
    }
  }

  async function loadInsights() {
    try {
      showInsights(await getJson('/api/admin/insights/settings'));
      insightsLoaded = true;
    } catch (error) {
      if (!insightsLoaded && !signal.aborted) cards.showError('Failed to load the statistics. Refresh to try again.');
      throw error;
    }
  }

  function showInsights({ pro, payouts, system: info }) {
    cards.update([
      { id: 'pro', node: <Card title='Pro users' value={pro.users} icon='star' tab='subscriptions' /> },
      {
        id: 'sales',
        node: (
          <Card
            title='Pro sales, website'
            value={pro.revenue}
            currency={true}
            icon='shopping_cart'
            tab='subscriptions'
            note={`${pro.orders} orders`}
          />
        ),
      },
      {
        id: 'due',
        node: (
          <Card
            title='Above the minimum payout'
            value={payouts.due.amount}
            currency={true}
            icon='account_balance'
            tab='payments'
            note={developers(payouts.due.developers)}
          />
        ),
      },
      {
        id: 'waiting',
        node: (
          <Card
            title='Not paid out yet'
            value={payouts.waiting.amount}
            currency={true}
            icon='payment'
            tab='payments'
            note={developers(payouts.waiting.developers)}
          />
        ),
      },
    ]);
    threshold.note.textContent = `${developers(payouts.due.developers)} of ${payouts.waiting.developers} with a balance reach it now.`;
    paypalNote.textContent = `${developers(payouts.paypal)} chose PayPal as the way to be paid.`;
    system.querySelector('.facts')?.remove();
    system.append(
      <Facts
        items={[
          ['Database', formatSize(info.database)],
          ['Traffic history', formatSize(info.traffic)],
          ['Database version', info.migration],
          ['Running for', formatUptime(info.uptime)],
          ['Node.js', info.node],
          ['Environment', info.environment],
        ].map(([name, value]) => ({ name, value: value ?? '—' }))}
      />,
    );
  }

  async function onPayPalToggle() {
    const value = paypal.checked;
    paypal.disabled = true;
    paypalStatus.textContent = 'Saving…';
    try {
      await saveConfig('paypal_payouts_enabled', value);
      flash(paypalStatus, value ? 'PayPal is on' : 'PayPal is off');
    } catch (error) {
      paypal.checked = !value;
      paypalStatus.textContent = '';
      alert('ERROR', error.message || 'Failed to save config');
    } finally {
      paypal.disabled = false;
    }
  }

  /** A number that can only be saved while it is valid and differs from the saved one. */
  function createNumberSetting({ key, id, icon, title, text, label, placeholder, check }) {
    const input = Ref();
    const status = <span className='setting-status' role='status' />;
    const note = <p className='panel-note' />;
    const button = <Button type='submit' variant='primary' label='Save' disabled={true} />;
    let saved = null;
    const root = (
      <Panel tagName='form' title={title} icon={icon} text={text} onsubmit={onSubmit} noValidate={true}>
        <div className='setting-input'>
          <Input id={id} inputRef={input} type='number' min={1} step={1} label={label} placeholder={placeholder} oninput={update} />
          {button}
        </div>
        {status}
        {note}
      </Panel>
    );
    return { root, show, status, note };

    /** Shows the saved value, unless another one was typed but not saved. */
    function show(value) {
      const typed = saved !== null && input.el.value !== saved;
      saved = String(value ?? '');
      if (!typed) input.el.value = saved;
      update();
    }

    function update() {
      const { value } = input.el;
      const changed = saved !== null && value !== saved;
      const problem = changed ? check(Number(value)) : '';
      button.disabled = !changed || Boolean(problem);
      status.classList.toggle('is-problem', Boolean(problem));
      status.textContent = problem || (changed ? `Now ${formatRupees(Number(saved))}, not saved yet` : '');
    }

    async function onSubmit(event) {
      event.preventDefault();
      if (button.disabled) return;
      const { value } = input.el;
      button.disabled = true;
      status.textContent = 'Saving…';
      try {
        await saveConfig(key, value);
        saved = value;
        update();
        if (input.el.value === saved) flash(status, 'Saved');
        // What the new amount means for payouts.
        loadInsights().catch((error) => console.error('Failed to load settings', error));
      } catch (error) {
        update();
        alert('ERROR', error.message || 'Failed to save config');
      }
    }
  }
}

async function saveConfig(key, value) {
  const res = await fetch('/api/admin/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, value }),
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
}

/** Shows a message for a moment, unless another one takes its place. */
function flash(status, text) {
  status.textContent = text;
  setTimeout(() => {
    if (status.textContent === text) status.textContent = '';
  }, 2000);
}

function formatSize(bytes) {
  if (bytes === null) return '—';
  const megabytes = bytes / 1024 ** 2;
  return megabytes < 1024 ? `${megabytes.toFixed(megabytes < 10 ? 1 : 0)} MB` : `${(megabytes / 1024).toFixed(1)} GB`;
}

function formatUptime(seconds) {
  const [days, hours, minutes] = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}
