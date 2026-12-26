import './style.scss';
import alert from 'components/dialogs/alert';
import MonthSelect from 'components/MonthSelect';
import { Facts, IconButton, Notice, Panel } from 'components/ui';
import YearSelect from 'components/YearSelect';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser, hideLoading, showLoading } from 'lib/helpers';
import Router from 'lib/Router';
import moment from 'moment';
import { PAYMENT_METHOD_ICONS, PAYMENT_METHOD_LABELS } from '../../../shared/paymentMethods';

let loggedInUser;

const formatDay = (date) => new Date(date).toLocaleDateString();

export default async function Earnings({ user }) {
  // Links to other developers have their id, the plain address is for your own.
  loggedInUser = user || (await getLoggedInUser())?.id;
  if (!loggedInUser) {
    Router.loadUrl('/login?redirect=/earnings');
    return null;
  }

  const paymentsTable = Ref();
  const earningsYear = Ref();
  const earningsMonth = Ref();
  const paymentsYear = Ref();
  const earnings = Reactive('…');

  let unpaidEarnings;
  let unpaidError;
  try {
    unpaidEarnings = await fetchJson('unpaid-earnings');
  } catch (error) {
    unpaidError = error.status === 409 ? 'Earnings under review. Unpaid balance is unavailable.' : error.message;
  }

  earningsMonth.onref = updateEarnings;
  paymentsTable.onref = renderPaymentsTable;

  return (
    <section id='earnings' className='ui'>
      <div className='page-head'>
        <h1>Earnings</h1>
        <p>What your plugins earned, and what was paid out.</p>
      </div>
      <div className='info'>
        <Panel
          title='Total earnings'
          controls={
            <div className='period'>
              <YearSelect ref={earningsYear} onChange={updateEarnings} />
              <MonthSelect ref={earningsMonth} onChange={updateEarnings} />
            </div>
          }
        >
          <div className='amount-large' role='status'>
            <span title='Your earnings'>{earnings}</span>
          </div>
          <p className='panel-note'>Earnings for each month are calculated on the 16th of the next month.</p>
        </Panel>
        <Panel title='Unpaid earnings'>
          {unpaidEarnings ? (
            <Facts
              items={[
                {
                  name: 'Balance',
                  value: `₹ ${unpaidEarnings.earnings.toLocaleString()}`,
                  note: `${formatDay(unpaidEarnings.from)} – ${formatDay(unpaidEarnings.to)}`,
                },
                { name: 'Payment threshold', value: `₹ ${unpaidEarnings.threshold.toLocaleString()}` },
              ]}
            />
          ) : (
            <Notice role='status' text={unpaidError} />
          )}
          <p className='panel-note'>
            Eligible payouts are initiated on the 16th and processed within 10 business days. <a href='/terms'>Payout terms</a>
          </p>
        </Panel>
      </div>
      <Panel title='Payments' controls={<YearSelect ref={paymentsYear} onChange={renderPaymentsTable} />}>
        <div className='table-container payments'>
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Amount</th>
                <th>Payment method</th>
                <th>Status</th>
                <th>Receipt</th>
              </tr>
            </thead>
            <tbody ref={paymentsTable} />
          </table>
        </div>
      </Panel>
    </section>
  );

  /**
   * Renders earnings table
   */
  async function updateEarnings() {
    try {
      showLoading();
      const selectedYear = earningsYear.el.value;
      const selectedMonth = earningsMonth.el.value;
      const totalEarnings = await fetchJson(`earnings/${selectedYear}/${selectedMonth}`);

      earnings.value = `₹ ${totalEarnings.earnings.toLocaleString()}`;
    } catch (error) {
      earnings.value = error.status === 409 ? 'Earnings under review' : error.message;
    } finally {
      hideLoading();
    }
  }

  /**
   * Render payments table
   */
  async function renderPaymentsTable() {
    try {
      showLoading();
      const year = paymentsYear.el.value;
      const payments = await fetchJson(`payments/${year}`);
      let content = (
        <tr>
          <td attr-colspan={5} className='empty-cell'>
            No payments yet
          </td>
        </tr>
      );
      if (payments.length) {
        content = payments.map((payment) => <Payment {...payment} />);
      }
      paymentsTable.el.content = content;
    } catch (error) {
      alert('Error', error.message);
    } finally {
      hideLoading();
    }
  }
}

function Payment(props) {
  const { payment_method_type: type, bank_name: bankName, bank_account_number: bankAccountNumber } = props;
  const details = { paypal: props.paypal_email, wallet: [props.wallet_type, props.wallet_address].filter(Boolean).join(' ') };
  const detail = details[type] ?? bankAccountNumber;

  return (
    <tr>
      <td className='download'>{moment(props.created_at).format('DD MMM YYYY')}</td>
      <td className='amount'>&#8377; {props.amount.toLocaleString()}</td>
      <td className='payment-method'>
        <div>
          <span className={`icon ${PAYMENT_METHOD_ICONS[type] || 'bank'}`} />
          <span>{bankName || PAYMENT_METHOD_LABELS[type]}</span>
          <span>{detail}</span>
        </div>
      </td>
      <td className='status'>{props.status}</td>
      <td className='download'>
        <IconButton icon='download' label='Download receipt' onclick={() => window.open(`/api/user/receipt/${props.id}`, '_blank')} />
      </td>
    </tr>
  );
}

/**
 * Fetch json data from server
 * @param {string} url
 */
async function fetchJson(url) {
  const res = await fetch(`/api/user/${url}?user=${loggedInUser}`);
  const json = await res.json();
  if (json.error) {
    throw Object.assign(new Error(json.error), { status: res.status });
  }
  return json;
}
