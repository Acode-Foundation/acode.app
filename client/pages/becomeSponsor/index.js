import './style.scss';
import CurrencySelector from 'components/currencySelector';
import alert from 'components/dialogs/alert';
import Input from 'components/input';
import { initiateSponsorCheckout } from 'components/razorpayCheckout';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser, withRedirect } from 'lib/helpers';
import { clearDraft, readDraft, readDraftLogo, removeDraftLogo, saveDraft, saveDraftLogo } from 'lib/sponsorDraft';
import getSponsorTiers from 'lib/sponsorTiers';
import { safeSponsorWebsite } from '../../../shared/sponsorWebsite';

const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
// The server makes it smaller.
const MAX_LOGO_SIZE = 5 * 1024 * 1024;
const DEFAULT_TIER = 'silver';

// What the sponsors page shows of each tier. The form asks for nothing else.
const TIER_FIELDS = {
  silver: ['website'],
  gold: ['website', 'logo'],
  platinum: ['website', 'logo', 'tagline'],
  titanium: ['website', 'logo', 'tagline'],
};
const fieldsOf = (tier) => TIER_FIELDS[tier] || [];

/** @param {{ tier?: string }} props The tier to start with, from the links of open tiers on the sponsors page */
export default async function BecomeSponsor({ tier: preselected } = {}) {
  const [user, { tiers, symbol, currency }] = await Promise.all([getLoggedInUser(), getSponsorTiers()]);
  const draft = readDraft();
  // The chosen one, or the one before a sign-in or a reload.
  let tier = [preselected, draft.tier, DEFAULT_TIER].find((key) => key && Object.hasOwn(tiers, key));
  let logo = null;

  const tierNameRef = Ref();
  const benefitsRef = Ref();
  const loginRef = Ref();
  const submitRef = Ref();
  const logoRef = Ref();
  const logoImageRef = Ref();
  const logoNameRef = Ref();
  const logoInputRef = Ref();

  const priceOf = (key) => `${symbol}${String(tiers[key].price).replace(/\.00$/, '')}`;

  const page = (
    <section id='become-sponsor-page'>
      <div className='page-head'>
        <h1>Become a sponsor</h1>
        <p>Help keep Acode free and open source for everyone.</p>
      </div>

      <form onsubmit={handleSubmit} oninput={keepText}>
        <div className='tiers-head'>
          <h2 id='tiers-title'>Choose your support</h2>
          <CurrencySelector>{`${symbol} ${currency}`}</CurrencySelector>
        </div>
        <div className='tiers' role='radiogroup' aria-labelledby='tiers-title'>
          {Object.entries(tiers).map(([key, { label }]) => (
            <label className='tier'>
              <input type='radio' name='tier' value={key} onchange={() => chooseTier(key)} />
              <span className='tier-name'>
                <span className={`tier-dot tier-${key}`} aria-hidden='true' />
                {label}
              </span>
              <span className='tier-price'>{priceOf(key)}</span>
            </label>
          ))}
        </div>

        <div className='sponsor-columns'>
          <div className='support'>
            <span className='icon favorite' aria-hidden='true' />
            <h2>You keep Acode going</h2>
            <p>Acode is a free, open source code editor used by thousands of developers. Sponsors help pay for the work on it.</p>
            <h3>
              As a <span ref={tierNameRef} /> sponsor you get, for 30 days:
            </h3>
            <ul ref={benefitsRef} />
            <p className='support-note'>One-time payment, it doesn't renew.</p>
          </div>

          <div className='details'>
            <div className='card-head'>
              <h2>Your details</h2>
              <p>Shown on the sponsors page. Your email stays private.</p>
            </div>

            <Input
              type='text'
              name='name'
              label='Name'
              required
              maxlength={200}
              placeholder='You or your company'
              autocomplete='name'
              value={draft.name ?? user?.name ?? ''}
            />
            <Input
              type='email'
              name='email'
              label='Email'
              required
              placeholder='your@email.com'
              autocomplete='email'
              value={draft.email ?? user?.email ?? ''}
            />
            <div data-field='website'>
              {/* Not of the type url, which refuses addresses without https:// */}
              <Input
                type='text'
                inputmode='url'
                name='website'
                label='Website (optional)'
                placeholder='example.com'
                autocomplete='url'
                value={draft.website || ''}
              />
            </div>
            <div data-field='tagline'>
              <Input
                type='text'
                name='tagline'
                label='Tagline (optional)'
                maxlength={80}
                placeholder='What you do, in a few words'
                autocomplete='off'
                value={draft.tagline || ''}
              />
            </div>
            <div data-field='logo'>
              <label ref={logoRef} className='logo-field' ondragover={handleDrag} ondragleave={handleDrag} ondrop={handleDrag}>
                <input
                  ref={logoInputRef}
                  type='file'
                  aria-label='Logo (optional)'
                  accept={LOGO_TYPES.join(',')}
                  onchange={(e) => {
                    chooseLogo(e.target.files?.[0]);
                    // So that the same file can be chosen again after it was removed.
                    e.target.value = '';
                  }}
                />
                <span ref={logoImageRef} className='logo-image'>
                  <span className='icon image' aria-hidden='true' />
                </span>
                <span className='logo-text'>
                  <span ref={logoNameRef} className='logo-name' />
                  <span>PNG, JPEG or WebP, up to 5 MB</span>
                </span>
                <button type='button' className='logo-remove' aria-label='Remove the logo' title='Remove the logo' onclick={removeLogo}>
                  <span className='icon clear' aria-hidden='true' />
                </button>
              </label>
            </div>

            <button ref={submitRef} type='submit' className='btn-pay' />
            <p className='form-note'>
              Secure payment with Razorpay.
              {!user && (
                <span>
                  {' '}
                  No account needed, but you can{' '}
                  <a href='/login' ref={loginRef}>
                    log in
                  </a>{' '}
                  to see this in your orders.
                </span>
              )}
            </p>
          </div>
        </div>
      </form>
    </section>
  );

  page.querySelector(`[name=tier][value=${tier}]`).checked = true;
  showTier();
  showLogo(null);
  // Without waiting, so that the form is there at once. A logo chosen in the meantime stays.
  if (draft.logo) {
    readDraftLogo().then((blob) => {
      if (blob && !logo) showLogo(blob, draft.logo);
    });
  }

  return page;

  function chooseTier(key) {
    tier = key;
    showTier();
    saveDraft({ tier });
    // Changing the currency or reloading keeps this tier and not the one of the link.
    const url = new URL(window.location);
    url.searchParams.set('tier', tier);
    window.history.replaceState(window.history.state, '', url);
  }

  function showTier() {
    const fields = fieldsOf(tier);
    const benefits = [
      'Your name on the sponsors page',
      fields.includes('website') && 'A link to your website',
      fields.includes('logo') && (tier === 'titanium' ? 'Your logo, in the largest size' : 'Your logo'),
      fields.includes('tagline') && 'Your tagline, close to the top',
    ];
    tierNameRef.el.textContent = tiers[tier].label;
    benefitsRef.el.replaceChildren(
      ...benefits.filter(Boolean).map((text) => (
        <li>
          <span className='icon check_circle' aria-hidden='true' />
          {text}
        </li>
      )),
    );
    for (const field of page.querySelectorAll('[data-field]')) field.hidden = !fields.includes(field.dataset.field);
    if (loginRef.el) loginRef.el.href = withRedirect('/login', `/become-sponsor?tier=${tier}`);
    showSubmitLabel();
  }

  function showSubmitLabel() {
    submitRef.el.textContent = submitRef.el.disabled ? 'One moment…' : `Pay ${priceOf(tier)}`;
  }

  function keepText({ target }) {
    if (['name', 'email', 'website', 'tagline'].includes(target.name)) saveDraft({ [target.name]: target.value });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const { elements } = e.target;
    const fields = fieldsOf(tier);
    const value = (name) => elements[name].value.trim();
    const sponsorData = { tier, name: value('name'), email: value('email') };

    if (!sponsorData.name || !sponsorData.email) {
      alert('Error', `Please enter your ${sponsorData.name ? 'email' : 'name'}`);
      return;
    }

    if (fields.includes('website') && value('website')) {
      sponsorData.website = safeSponsorWebsite(value('website'));
      if (!sponsorData.website) {
        alert('Error', 'Please check the website. It should look like example.com');
        return;
      }
    }
    if (fields.includes('tagline') && value('tagline')) sponsorData.tagline = value('tagline');

    submitRef.el.disabled = true;
    showSubmitLabel();
    try {
      if (fields.includes('logo') && logo) sponsorData.image = await readAsDataUrl(logo);
      // The form stays as it is when the payment is closed or fails, to try again.
      await initiateSponsorCheckout(sponsorData, {
        onPaid: clearDraft,
        onSuccess: () => {
          window.location = '/sponsors';
        },
      });
    } catch (error) {
      console.error('Failed to start the sponsorship:', error);
      alert('Error', 'The logo could not be read. Please choose it again.');
    } finally {
      submitRef.el.disabled = false;
      showSubmitLabel();
    }
  }

  function chooseLogo(file) {
    if (!file) return;
    if (!LOGO_TYPES.includes(file.type)) {
      alert('Error', 'Please choose a PNG, JPEG or WebP image');
      return;
    }
    if (file.size > MAX_LOGO_SIZE) {
      alert('Error', 'The logo must be 5 MB or smaller');
      return;
    }
    showLogo(file, file.name);
    saveDraftLogo(file);
  }

  /** @param {Blob | null} blob */
  function showLogo(blob, name = 'Add your logo (optional)') {
    const old = logoImageRef.el.querySelector('img');
    if (old) {
      URL.revokeObjectURL(old.src);
      old.remove();
    }
    logo = blob;
    if (blob) logoImageRef.el.append(<img src={URL.createObjectURL(blob)} alt='' />);
    logoRef.el.classList.toggle('has-logo', Boolean(blob));
    logoNameRef.el.textContent = name;
  }

  function removeLogo(e) {
    // The button is in the label of the file input.
    e.preventDefault();
    showLogo(null);
    removeDraftLogo();
    logoInputRef.el.focus();
  }

  function handleDrag(e) {
    e.preventDefault();
    logoRef.el.classList.toggle('drag-over', e.type === 'dragover');
    if (e.type === 'drop') chooseLogo(e.dataTransfer?.files?.[0]);
  }
}

/** @param {Blob} blob */
function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
