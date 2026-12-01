import './earningsHolds.scss';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import createRefreshButton from 'components/refreshButton';
import { formatExactNumber } from 'lib/formatNumber';

// Recalculating the month clears `recalculable` reasons, so clearing them by hand is a last resort.
const GOOGLE_REVIEW = 'GOOGLE_PURCHASE_REVIEW_REQUIRED';
const REASONS = {
  [GOOGLE_REVIEW]: {
    title: 'A Google Play sale may be paid twice',
  },
  INVALID_GOOGLE_REPORT: {
    title: 'The Google earnings report has invalid entries',
    action: 'Wait for a corrected report, then recalculate this month. The hold clears itself when that succeeds.',
    recalculable: true,
  },
  MISSING_RAZORPAY_INR: {
    title: 'A Razorpay order has no original INR amount',
    action: 'Repair the order, then recalculate this month. The hold clears itself when that succeeds.',
    recalculable: true,
  },
  EARNINGS_RUN_FAILED: {
    title: 'The monthly run failed for this developer',
    action: 'Fix the cause in the server log, then recalculate this month. The hold clears itself when that succeeds.',
    recalculable: true,
  },
};

const PAYOUT_LABELS = { none: 'In a payout not yet sent', paid: 'Already paid', initiated: 'Payout started', unknown: 'Payout status unknown' };

export default function EarningsHolds({ signal }) {
  let requestController;
  signal.addEventListener('abort', () => requestController?.abort(), { once: true });

  const summary = <p className='holds-summary' role='status' />;
  const list = <ul className='holds-list' />;
  const invalid = <div className='holds-invalid' hidden />;
  const root = (
    <div className='earnings-holds'>
      {summary}
      {list}
      {invalid}
    </div>
  );

  const refresh = createRefreshButton({ label: 'Refresh earnings holds', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  refresh.run(false);
  return root;

  async function load() {
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    try {
      const res = await fetch('/api/admin/earnings-holds', { signal: requestSignal, cache: 'no-store' });
      const json = await res.json();
      if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
      if (requestSignal.aborted) return false;
      render(json);
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      // Never leave an outdated list that looks current.
      list.replaceChildren();
      invalid.hidden = true;
      summary.textContent = error.message || 'Failed to load earnings holds';
      return false;
    }
  }

  function render({ holds, invalidMarkers }) {
    // Every hold of a developer reports the same unpaid balance.
    const blocked = new Map(holds.map((hold) => [hold.userId, balance(hold.unpaidBalance)]));
    const known = [...blocked.values()].filter((amount) => amount != null);
    const total = known.reduce((sum, amount) => sum + amount, 0);
    // Never let a missing balance read as nothing blocked.
    let amount = money(total);
    if (!known.length) amount = 'an unknown amount';
    else if (known.length < blocked.size) amount = `at least ${amount}`;
    summary.textContent = holds.length
      ? `${count(blocked.size, 'developer')} will not be paid until their holds are cleared: ${amount} of unpaid earnings is blocked (${count(holds.length, 'held month')}).`
      : 'No earnings are on hold.';
    if (!holds.length && invalidMarkers.length) summary.textContent = 'No valid holds, but damaged records are blocking payouts.';

    list.replaceChildren(...[...holds].sort((a, b) => a.year - b.year || a.month - b.month || a.userId - b.userId).map((hold) => <Hold {...hold} />));

    invalid.hidden = !invalidMarkers.length;
    invalid.replaceChildren(
      <h3>Damaged records</h3>,
      <p>These block payouts too, but cannot be cleared here. They have to be corrected in the database.</p>,
      <ul>
        {invalidMarkers.map((marker) => (
          <li>
            <code>{marker.key}</code>
            <code>{marker.value}</code>
          </li>
        ))}
      </ul>,
    );
  }

  function Hold(hold) {
    const { userId, user, codes, saved, unpaidBalance } = hold;
    const google = codes.includes(GOOGLE_REVIEW);
    const googleOrders = (hold.orders || []).filter((order) => order.code === GOOGLE_REVIEW);
    const likely = googleOrders.some((order) => order.matched);
    const warning = savedWarning(hold);
    const downloads = downloadsWarning(hold);
    const button = (
      <button type='button' className='clear-hold' onclick={() => clear(hold, button)}>
        Clear hold
      </button>
    );

    const recalculateButton = canRecalculate(hold) && (
      <button type='button' className='recalculate-hold' onclick={() => recalculate(hold, [button, recalculateButton])}>
        Recalculate
      </button>
    );

    return (
      <li className='hold' data-user={userId}>
        <div className='hold-head'>
          <div className='hold-user'>
            <a href={`/profile/${userId}`}>{user?.name || `User ${userId}`}</a>
            <span>{user?.email || 'Account not found'}</span>
          </div>
          <span className='hold-period'>
            Held month <strong>{period(hold)}</strong>
          </span>
        </div>

        <dl className='hold-stakes'>
          <div className='stake-blocked'>
            <dt>Payouts blocked</dt>
            <dd>{balance(unpaidBalance) == null ? 'Unknown' : money(unpaidBalance)}</dd>
            <dd className='stake-note'>All unpaid earnings of this developer, until every hold is cleared</dd>
          </div>
          {google && <AtRisk orders={googleOrders} paidPlugins={hold.paidPlugins} likely={likely} />}
          <div>
            <dt>{period(hold)} earnings</dt>
            <dd>{saved.length ? saved.map(({ amount }) => money(amount)).join(' / ') : 'Not saved'}</dd>
            <dd className='stake-note'>{saved.length ? saved.map(payoutLabel).join(' / ') : 'Not paid yet'}</dd>
          </div>
        </dl>

        <ul className='hold-reasons'>
          {codes.map((code) =>
            code === GOOGLE_REVIEW ? (
              <GoogleReview hold={hold} orders={googleOrders} likely={likely} />
            ) : (
              <li>
                <strong>{REASONS[code]?.title || code}</strong>
                <span>{REASONS[code]?.action || 'Review the earnings of this month before clearing the hold.'}</span>
              </li>
            ),
          )}
        </ul>

        {warning && <p className='hold-warning'>{warning}</p>}
        {downloads && <p className='hold-warning'>{downloads}</p>}
        <div className='hold-actions'>
          {button}
          {recalculateButton}
        </div>
      </li>
    );
  }

  async function clear(hold, button) {
    const name = hold.user?.name || `User ${hold.userId}`;
    const message = [
      `${name} can be paid again once no other hold remains. Only clear ${period(hold)} after you have reviewed it.`,
      savedWarning(hold),
      downloadsWarning(hold),
      hold.saved.some(({ payout }) => payout) && 'This month is already part of a payout. Clearing the hold does not change that payout.',
      canRecalculate(hold) && 'Recalculating this month would clear the calculation problem and save its earnings.',
    ]
      .filter(Boolean)
      .join(' ');
    if (!(await confirm('Clear earnings hold?', message, { okLabel: 'Clear hold' }))) return;

    button.disabled = true;
    try {
      // The server refuses to clear anything that changed since this list was loaded.
      await send(hold, '', 'DELETE', { snapshot: hold.snapshot });
    } catch (error) {
      alert('ERROR', error.message || 'Failed to clear the hold');
    }
    button.disabled = false;
    await load();
  }

  async function recalculate(hold, buttons) {
    const name = hold.user?.name || `User ${hold.userId}`;
    const message = `The earnings of ${name} for ${period(hold)} are calculated again from the latest reports and saved. No payout is started.`;
    if (!(await confirm('Recalculate earnings?', message, { okLabel: 'Recalculate' }))) return;

    for (const button of buttons) button.disabled = true;
    const recalculateButton = buttons.at(-1);
    recalculateButton.textContent = 'Recalculating...';
    try {
      const { earnings, remainingCodes } = await send(hold, '/recalculate', 'POST', {});
      const rest = remainingCodes.length ? ' This month still needs a manual review before it can be paid.' : '';
      alert('Earnings saved', `${money(earnings)} saved for ${period(hold)}.${rest}`, undefined, false, { icon: 'payment', variant: 'success' });
    } catch (error) {
      alert('ERROR', error.message || 'Failed to recalculate the earnings');
    }
    for (const button of buttons) button.disabled = false;
    recalculateButton.textContent = 'Recalculate';
    await load();
  }
}

// The server applies the same rules; this only hides a button that could not work.
function canRecalculate({ codes, saved, hasDownloads }) {
  if (hasDownloads === false || saved.length > 1 || saved[0]?.payout) return false;
  const manual = codes.some((code) => !REASONS[code]?.recalculable);
  return codes.some((code) => REASONS[code]?.recalculable) && (!manual || !saved.length);
}

async function send(hold, action, method, body) {
  const res = await fetch(`/api/admin/earnings-holds/${hold.userId}/${hold.year}/${hold.month}${action}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
  return json;
}

const ORDER_LABELS = { pending: 'Still pending', canceled: 'Canceled or refunded', missing: 'Order record missing', unknown: 'State unknown' };

// The order was pending when its month was calculated and completed later, which moved it into the month it completed in.
function GoogleReview({ hold, orders, likely }) {
  const month = period(hold);
  const gpa = orders.some((order) => order.orderId);
  const many = orders.length > 1;
  const review = reviewText(month, orders);
  const search = `requires earnings review for user ${hold.userId}, ${hold.year}-${hold.month + 1}`;
  let heading = 'Find the order';
  if (orders.length) heading = `${likely ? 'Likely order' : 'Order'}${many ? 's' : ''} to check`;
  return (
    <li className='google-review'>
      <strong>{REASONS[GOOGLE_REVIEW].title}</strong>
      <span>{review.intro}</span>

      <h4>{heading}</h4>
      {orders.length ? (
        <ul className='hold-orders'>
          {orders.map((order) => (
            <li>
              <strong>Order #{String(order.id)}</strong>
              {order.orderId && <code>{order.orderId}</code>}
              {(order.pluginName || order.pluginId) && <span>{order.pluginName || order.pluginId}</span>}
              <span>{placed(order, month)}</span>
              {order.completedAt && <span>Completed {String(order.completedAt).slice(0, 16)} UTC</span>}
              {ORDER_LABELS[order.state] && <span className={`order-state order-${order.state}`}>{ORDER_LABELS[order.state]}</span>}
              {hasSalePrice(order) && <span>{saleAmount(order)}</span>}
            </li>
          ))}
        </ul>
      ) : null}
      {likely && (
        <div className='hold-orders-missing'>
          <span>
            {`This hold has no saved order, so ${many ? 'these orders were' : 'this order was'} found by time around when the hold was placed. To confirm, search the server log for this text:`}
          </span>
          <LogSearch text={search} />
          <span>The line it finds reads "Google purchase 1234 requires…": that number is the order ID.</span>
        </div>
      )}
      {!orders.length && (
        <div className='hold-orders-missing'>
          <span>The order ID is unknown because this hold has no saved order. Search the server log for this text:</span>
          <LogSearch text={search} />
          <span>The line it finds reads "Google purchase 1234 requires…": that number is the order ID (purchase_order.id).</span>
        </div>
      )}
      {likely && (
        <p className='hold-warning likely-warning'>
          {many
            ? 'These orders are likely time matches, not confirmed orders. Confirm the order IDs in the server log before changing earnings.'
            : 'This order is a likely time match, not a confirmed order. Confirm the order ID in the server log before changing earnings.'}
        </p>
      )}

      <h4>How to resolve</h4>
      <ol className='hold-steps'>
        <li>
          Look for {many ? 'each order' : 'the order'}
          {gpa ? ` (${many ? 'their' : 'its'} GPA ID)` : ''} in the Google Play earnings report of {month}.
        </li>
        <li>
          <b>Listed there:</b> {review.listed}
          {review.rules && (
            <ul className='hold-rules'>
              {review.rules.map((rule) => (
                <li>{rule}</li>
              ))}
            </ul>
          )}
        </li>
        <li>
          <b>Not listed:</b> nothing was counted twice, so nothing needs to change.
        </li>
        <li>{review.clear}</li>
      </ol>
    </li>
  );
}

function placed(order, month) {
  if (order.createdAt) return `Placed ${String(order.createdAt).slice(0, 16)} UTC`;
  // The hold's month is when a likely matched order was placed.
  return order.matched ? `Likely placed in ${month}` : 'Original date unknown';
}

function AtRisk({ orders, paidPlugins, likely }) {
  let value;
  let note;
  if (orders.length) {
    const priced = orders.filter(hasSalePrice);
    value = priced.length ? totalByCurrency(priced) : 'Unknown';
    // purchase_order.amount is the estimate until Google's report replaces it with the payout after Google's fee.
    if (!priced.length) note = 'No amount is recorded. Check the order in Google Play.';
    else if (priced.length < orders.length)
      note = `Recorded amount of ${priced.length} of ${count(orders.length, 'order')}; the rest have none recorded.`;
    else
      note = `Recorded amount of ${orders.length === 1 ? 'the order' : count(orders.length, 'order')}: its price, or Google's payout after its fee once reported. The developer's share is less.`;
    if (likely)
      note = `Likely match: confirm ${orders.length > 1 ? 'the order IDs' : 'the order ID'} in the server log before using this amount. ${note}`;
  } else if (paidPlugins?.length) {
    const prices = paidPlugins.map(({ price }) => price);
    const [low, high] = [Math.min(...prices), Math.max(...prices)];
    value = low === high ? money(low) : `${money(low)} to ${money(high)}`;
    note = `One sale of ${paidPlugins.map(({ name, price }) => `${name} (${money(price)})`).join(', ')}, at today's prices. The developer's share is less.`;
  } else {
    value = 'One sale';
    note = 'The order is unknown and the developer has no paid plugins now.';
  }
  return (
    <div className='stake-risk'>
      <dt>May be paid twice</dt>
      <dd>{value}</dd>
      <dd className='stake-note'>{note}</dd>
    </div>
  );
}

function LogSearch({ text }) {
  const button = (
    <button type='button' className='copy-log' onclick={copy}>
      Copy search text
    </button>
  );
  const code = <code>{text}</code>;
  // Only this element is announced, not the search text beside it.
  const status = <span className='copy-status' role='status' />;
  let timer;
  return (
    <span className='log-search'>
      {code}
      {button}
      {status}
    </span>
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = 'Copied';
    } catch {
      // Without clipboard access, select the text so it can be copied by hand.
      getSelection()?.selectAllChildren(code);
      status.textContent = 'Text selected, copy it manually';
    }
    // A newer copy keeps its status for the full time.
    clearTimeout(timer);
    timer = setTimeout(() => {
      status.textContent = '';
    }, 3000);
  }
}

const OUTCOME_ORDER = ['later', 'same', 'pending', 'canceled', 'other'];

/**
 * What happened to the held orders since their month was calculated, and what to do if the month counted them.
 * Orders in different situations list one rule per situation, worded like the text for that situation alone.
 */
function reviewText(month, orders) {
  const text = reviewSteps(month, orders);
  // The monthly run saves a month and starts its payout in one pass, held back only by a hold that still exists.
  const deferred = orders.some((order) => ['later', 'pending'].includes(outcome(order, month)));
  return {
    ...text,
    clear: deferred
      ? 'Clear the hold only after that correction is saved. The monthly run pays the developer as soon as no hold is left, so clearing it earlier lets the duplicate be paid.'
      : 'Clear the hold.',
  };
}

function reviewSteps(month, orders) {
  const many = orders.length > 1;
  const it = many ? 'they' : 'it';
  const It = many ? 'They' : 'It';
  const was = many ? 'were' : 'was';
  const them = many ? 'them' : 'it';
  const pending = `${many ? `${orders.length} Google Play sales` : 'A Google Play sale'} from ${month} ${was} still pending when that month was calculated.`;
  const share = "the developer's share";
  const outcomes = OUTCOME_ORDER.filter((name) => orders.some((order) => outcome(order, month) === name));
  const later = [...new Set(orders.map(({ completedAt }) => completionMonth(completedAt)).filter((name) => name && name !== month))].join(' and ');
  const rules = {
    later: `An order that completed in a later month will be paid again: once that month's earnings are saved, subtract ${share} from them.`,
    same: `An order that completed within ${month} was counted twice: subtract ${share} once from their unpaid earnings.`,
    pending: `A pending order will be counted again when it completes: once that month's earnings are saved, subtract ${share} from them.`,
    canceled: `A canceled or refunded order will not be paid again: subtract ${share} from their unpaid earnings only if the refund was not deducted already.`,
    other: `An order whose completion is not recorded: check it in Google Play, and subtract ${share} from their unpaid earnings if it was paid twice.`,
  };

  if (!orders.length) {
    // An older hold without its orders: nothing is known about what happened since.
    return {
      intro: `${pending} A sale that completes later counts in the month it completes, so ${month} may have counted it already.`,
      listed: `it was paid in ${month} and may be paid again. Subtract ${share} from their unpaid earnings in user_earnings.`,
    };
  }
  if (outcomes.length > 1) {
    return {
      intro: `${pending} They are now in different situations, so check each order below.`,
      listed: 'handle each order by its situation:',
      rules: outcomes.map((name) => rules[name]),
    };
  }
  switch (outcomes[0]) {
    case 'later':
      return {
        intro: `${pending} ${It} completed later and now count${many ? '' : 's'} in ${later}, but ${month} may have counted ${them} already.`,
        listed: `${it} ${was} paid in ${month} and will be paid again. Once their ${later} earnings are saved, subtract ${share} from them in user_earnings.`,
      };
    case 'same':
      return {
        intro: `${pending} ${It} completed within ${month}, which may have counted ${them} twice.`,
        listed: `${it} ${was} counted twice in ${month}. Subtract ${share} once from their unpaid earnings in user_earnings.`,
      };
    case 'pending':
      return {
        intro: `${pending} ${many ? 'They are' : 'It is'} still pending. ${month} may have counted ${them} already, and completing would count ${them} again.`,
        listed: `${it} ${was} paid in ${month} and will be counted again on completion. Once ${it} complete${many ? '' : 's'} and that month's earnings are saved, subtract ${share} from them.`,
      };
    case 'canceled':
      return {
        intro: `${pending} ${many ? 'They were' : 'It was'} later canceled or refunded, but ${month} may have paid for ${them}.`,
        listed: `${it} ${was} paid in ${month} but will not be paid again. Confirm the refund in Google Play, and subtract ${share} from their unpaid earnings only if the refund was not deducted already.`,
      };
    default:
      return {
        intro: `${pending} When ${it} completed is not recorded, so ${month} may have counted ${them} already. Check ${them} in Google Play.`,
        listed: `${it} ${was} paid in ${month} and may be paid again. Subtract ${share} from their unpaid earnings in user_earnings.`,
      };
  }
}

function outcome({ state, completedAt }, month) {
  if (state === 'pending' || state === 'canceled') return state;
  // Only a purchased order can have completed; older responses send no state at all.
  if (state !== undefined && state !== 'purchased') return 'other';
  const completed = completionMonth(completedAt);
  if (!completed) return 'other';
  return completed === month ? 'same' : 'later';
}

/** The server sends only positive amounts; an older response may still carry 0 for a refunded order. */
function hasSalePrice({ amount }) {
  return Number(amount) > 0;
}

/** Sums of each currency: amounts in different currencies cannot be added up. */
function totalByCurrency(orders) {
  const totals = new Map();
  for (const order of orders) {
    const currency = currencyOf(order);
    totals.set(currency, (totals.get(currency) || 0) + Number(order.amount));
  }
  return [...totals].map(([currency, amount]) => saleAmount({ amount, currency })).join(' + ');
}

function currencyOf({ currency }) {
  return typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'INR';
}

const CURRENCY_FORMATS = new Map();

function saleAmount(order) {
  const currency = currencyOf(order);
  const amount = Number(order.amount);
  if (currency === 'INR') return money(amount);
  if (!CURRENCY_FORMATS.has(currency)) {
    try {
      CURRENCY_FORMATS.set(currency, new Intl.NumberFormat('en', { style: 'currency', currency }));
    } catch {
      // An unknown code from the store is still worth showing.
      CURRENCY_FORMATS.set(currency, null);
    }
  }
  return CURRENCY_FORMATS.get(currency)?.format(amount) ?? `${amount} ${currency}`;
}

function completionMonth(timestamp) {
  const match = /^(\d{4})-(\d{2})/.exec(timestamp || '');
  return match ? period({ year: Number(match[1]), month: Number(match[2]) - 1 }) : null;
}

/** The balance, or null when the server did not report a usable one. */
function balance(value) {
  return value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
}

function payoutLabel({ payout }) {
  return payout ? `${PAYOUT_LABELS[payout.status]} (payout #${payout.id})` : 'Not paid yet';
}

function savedWarning(hold) {
  const { length } = hold.saved;
  if (length === 1) return null;
  if (length) {
    return `${period(hold)} was saved ${length} times. It cannot be recalculated or added to a payout until the wrong rows are removed from the database.`;
  }
  return `The earnings of ${period(hold)} were never saved. If you clear the hold now, they will be missing from the next payout.`;
}

function downloadsWarning(hold) {
  // Recalculating is not possible anyway once the month is in a payout or saved twice.
  if (hold.hasDownloads !== false || !canRecalculate({ ...hold, hasDownloads: true })) return null;
  if (hold.damagedDownloads) {
    return `The kept download earnings of ${period(hold)} are damaged, so it cannot be recalculated. Correct ${hold.damagedDownloads} in the app_config table first.`;
  }
  const action = hold.saved.length ? 'Check its saved earnings' : 'Save its earnings in the database';
  return `The download records of ${period(hold)} are missing, so it can no longer be recalculated. ${action} before clearing the hold.`;
}

const MONTH_FORMAT = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function period({ year, month }) {
  return MONTH_FORMAT.format(new Date(Date.UTC(year, month, 1)));
}

function money(amount) {
  return formatExactNumber(amount, { currency: true });
}

function count(number, noun) {
  return `${number} ${noun}${number === 1 ? '' : 's'}`;
}
