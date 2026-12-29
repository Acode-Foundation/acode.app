import './style.scss';
import Carousel from 'components/carousel';
import CurrencySelector from 'components/currencySelector';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import { initiateProCheckout } from 'components/razorpayCheckout';
import Ref from 'html-tag-js/ref';
import { isIOSSource } from 'lib/appSource';
import { getLoggedInUser, hideLoading, showLoading, withRedirect } from 'lib/helpers';
import { appIcons, proIconIndex } from './appIcons';
import ThemePreview from './themePreview';
import themes from './themes.json';

export default async function Pro({ redirect }) {
  if (isIOSSource())
    return (
      <section>
        <div className='page-head'>
          <h1>Acode Pro</h1>
          <p>Purchase or restore Acode Pro in the app under Settings.</p>
        </div>
        <a href='/link-pro'>Link your purchase to your Acode account</a>
      </section>
    );
  const statusRef = Ref();
  const loggedInUser = await getLoggedInUser();

  showLoading();
  let proStatus;
  try {
    proStatus = await fetch('/api/razorpay/pro-status').then((res) => res.json());
  } catch {
    return <div className='error'>Something went wrong!</div>;
  } finally {
    hideLoading();
  }

  if (proStatus.error) return <div className='error'>{proStatus.error}</div>;

  const { isPro, refundEligible, purchasedAt } = proStatus;

  return (
    <section id='pro-page'>
      <div className='pro-column'>
        <h1>Acode Pro</h1>
        <div className='pro-icons' aria-hidden='true'>
          <Carousel items={appIcons.map((icon) => <img src={icon} alt='' draggable='false' />)} size={88} selected={proIconIndex} />
        </div>
        <ul className='pro-benefits'>
          <Benefit icon='advertisement' text='No ads, permanently' />
          <Benefit icon='palette' text={`${themes.length} more themes, plus your own`} />
          <Benefit icon='star' text='All app icons, including Pro' />
          <Benefit icon='published_with_changes' text='Settings sync and backup' />
          <Benefit icon='verified' text='A Pro badge on your profile' />
          <Benefit icon='favorite' text='Support open source Acode' />
        </ul>
      </div>

      <div className='pro-column'>
        <ThemePreview themes={themes} />
        <div ref={statusRef} className='pro-action'>
          {renderAction()}
        </div>

        <div className='pro-notes'>
          <Note title='100% of proceeds' text='Go to the maintainers' />
          <Note title='2-hour refunds' text='No questions asked' />
        </div>
        {!isPro && (
          <p className='pro-link'>
            Bought Pro in the App Store or Google Play? <a href='/link-pro'>Link it to your account</a>
          </p>
        )}
      </div>
    </section>
  );

  function renderAction() {
    if (!loggedInUser) {
      return (
        <div className='buy-section'>
          <CurrencySelector className='price-tag'>
            <span className='currency'>{proStatus.symbol}</span>
            <span className='amount'>{proStatus.price}</span>
          </CurrencySelector>
          <p className='one-time'>One-time payment. No subscription.</p>
          <a href={withRedirect('/login', redirect === 'app' ? '/pro?redirect=app' : '/pro')} className='btn-buy' data-google-vignette='false'>
            Log in to get Acode Pro
          </a>
        </div>
      );
    }

    if (isPro) {
      return (
        <div className='pro-active'>
          <div className='active-badge'>
            <span className='icon verified' />
            <span>You have Acode Pro</span>
          </div>
          <p className='thank-you'>Thank you for supporting open source!</p>
          {refundEligible && (
            <div className='refund-section'>
              <p className='refund-info'>
                Purchased {formatTimeAgo(purchasedAt)} &middot; Refund window closes in {formatTimeRemaining(purchasedAt)}
              </p>
              <button type='button' className='btn-refund' onclick={handleRefund}>
                Request Refund
              </button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div className='buy-section'>
        <CurrencySelector className='price-tag'>
          <span className='currency'>{proStatus.symbol}</span>
          <span className='amount'>{proStatus.price}</span>
        </CurrencySelector>
        <p className='one-time'>One-time payment. No subscription.</p>
        <button type='button' className='btn-buy' onclick={handleBuy}>
          Get Acode Pro
        </button>
      </div>
    );
  }

  /**
   * On success
   * @param {'buy'|'refund'} action
   * @returns
   */
  function onSuccess(action) {
    if (redirect === 'app') {
      window.location = `acode://pro/${action}/`;
      return;
    }

    window.location.reload();
  }

  async function handleBuy() {
    const btn = statusRef.el.get('.btn-buy');
    if (btn) btn.disabled = true;

    const userInfo = { email: loggedInUser.email, name: loggedInUser.name };
    await initiateProCheckout(
      userInfo,
      () => onSuccess('buy'),
      () => {
        if (btn) btn.disabled = false;
      },
    );
  }

  async function handleRefund() {
    const confirmed = await confirm(
      'Refund Acode Pro',
      'Are you sure you want to refund? You will lose Pro, unless your account has another purchase of it.',
    );
    if (!confirmed) return;

    showLoading();
    try {
      const res = await fetch('/api/razorpay/refund-pro', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json();

      if (data.success) {
        onSuccess('refund');
      } else {
        alert('Error', data.error || 'Failed to process refund');
      }
    } catch (error) {
      alert('Error', error.message || 'Failed to process refund');
    } finally {
      hideLoading();
    }
  }

  function formatTimeAgo(dateStr) {
    if (!dateStr) return '';
    const diff = Date.now() - new Date(dateStr).getTime();
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m ago`;
  }

  function formatTimeRemaining(dateStr) {
    if (!dateStr) return '';
    const twoHours = 2 * 60 * 60 * 1000;
    const remaining = twoHours - (Date.now() - new Date(dateStr).getTime());
    if (remaining <= 0) return '0m';
    const hours = Math.floor(remaining / 3600000);
    const minutes = Math.floor((remaining % 3600000) / 60000);
    if (hours > 0) return `${hours}h ${minutes}m`;
    return `${minutes}m`;
  }
}

function Note({ title, text }) {
  return (
    <p>
      <strong>{title}</strong>
      <span>{text}</span>
    </p>
  );
}

function Benefit({ icon, text }) {
  return (
    <li>
      <span className={`icon ${icon}`} />
      <span>{text}</span>
    </li>
  );
}
