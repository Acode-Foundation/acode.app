import './main.scss';
import AnnouncementBanner from 'components/announcementBanner';
import ThemeSwitch, { ThemeRow } from 'components/themeSwitch';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getAccountRedirect, isIOSSource, safeAccountRedirect } from 'lib/appSource';
import { gravatar } from 'lib/helpers';
import digitalOceanLogo from 'res/digitalocean-icon.svg';
import logo from 'res/logo.svg';
import { isAccountRoute, isAdminRoute } from '../shared/adPolicy';

const accountButtonRef = Ref();
const userMenuRef = Ref();
const siteLinksRef = Ref();
const userName = Reactive('Profile');

function SiteHeader({ routes }) {
  return (
    <header id='main-header' data-name='header'>
      <label attr-for='nav-menu-toggler' className='icon menu' />
      <nav>
        <a className='logo' href='/' data-google-vignette='false'>
          <img src={logo} alt='Acode' />
          <span className='text'>Acode</span>
        </a>
      </nav>
      <input hidden type='checkbox' id='nav-menu-toggler' />
      <label attr-for='nav-menu-toggler' className='mask' />
      <nav ref={siteLinksRef}>
        {routes.map(({ href, text, icon }) => (
          <a href={href}>
            {icon && <span className={`icon ${icon}`} />} {text}
          </a>
        ))}
      </nav>
      <nav>
        <span ref={accountButtonRef} />
      </nav>
    </header>
  );
}

/** The router reloads the page between the site and the admin panel, so each has its own header from the start. */
function AdminHeader() {
  return (
    <header id='main-header' className='admin-header' data-name='header'>
      <h1>
        {/* The only link to the site. */}
        <a className='admin-home' href='/' data-google-vignette='false' title='View site' aria-label='View site'>
          <span className='admin-logo' style={{ maskImage: `url("${logo}")` }} />
        </a>
        <span className='admin-name'>Admin Panel</span>
      </h1>
      {/* The admin page puts the open tab's title and refresh button here. */}
      <div id='admin-heading' />
      <nav>
        <span id='admin-actions' />
        <span ref={accountButtonRef} />
      </nav>
    </header>
  );
}

export default ({ routes }) => (
  <>
    <input hidden type='checkbox' id='user-menu-toggler' />
    <AnnouncementBanner />
    {isAdminRoute(location.pathname) ? <AdminHeader /> : <SiteHeader routes={routes} />}
    <main />
    <footer className='google-anno-skip'>
      <div className='footer-content'>
        <div className='footer-section footer-brand'>
          <div className='footer-logo'>
            <img src={logo} alt='Acode' />
            <span>Acode</span>
          </div>
          <p className='footer-description'>A powerful, extensible, open-source code editor for Android and iOS.</p>
          <div className='footer-social'>
            <a href='https://github.com/acode-foundation/acode' target='_blank' rel='noreferrer' title='GitHub'>
              <svg width='20' height='20' viewBox='0 0 24 24' fill='currentColor'>
                <title>GitHub</title>
                <path d='M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z' />
              </svg>
            </a>
            <a href='https://www.linkedin.com/company/foxbiz-io/' target='_blank' rel='noreferrer' title='LinkedIn'>
              <svg width='20' height='20' viewBox='0 0 24 24' fill='currentColor'>
                <title>LinkedIn</title>
                <path d='M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 01-2.063-2.065 2.064 2.064 0 112.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z' />
              </svg>
            </a>
            <a href='https://x.com/foxbiz_io' target='_blank' rel='noreferrer' title='X (Twitter)'>
              <svg width='20' height='20' viewBox='0 0 24 24' fill='currentColor'>
                <title>X (Twitter)</title>
                <path d='M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z' />
              </svg>
            </a>
            <a href='https://discord.gg/vVxVWYUAWD' target='_blank' rel='noreferrer' title='Discord'>
              <svg width='20' height='20' viewBox='0 0 24 24' fill='currentColor'>
                <title>Discord</title>
                <path d='M20.317 4.37a19.791 19.791 0 00-4.885-1.515.074.074 0 00-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 00-5.487 0 12.64 12.64 0 00-.617-1.25.077.077 0 00-.079-.037A19.736 19.736 0 003.677 4.37a.07.07 0 00-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 00.031.057 19.9 19.9 0 005.993 3.03.078.078 0 00.084-.028 14.09 14.09 0 001.226-1.994.076.076 0 00-.041-.106 13.107 13.107 0 01-1.872-.892.077.077 0 01-.008-.128 10.2 10.2 0 00.372-.292.074.074 0 01.077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 01.078.01c.12.098.246.198.373.292a.077.077 0 01-.006.127 12.299 12.299 0 01-1.873.892.077.077 0 00-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 00.084.028 19.839 19.839 0 006.002-3.03.077.077 0 00.032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 00-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z' />
              </svg>
            </a>
            <a href='https://t.me/foxdebug_acode' target='_blank' rel='noreferrer' title='Telegram'>
              <svg width='20' height='20' viewBox='0 0 100 100' fill='currentColor'>
                <title>Telegram</title>
                <path d='M88.723,12.142C76.419,17.238,23.661,39.091,9.084,45.047c-9.776,3.815-4.053,7.392-4.053,7.392    s8.345,2.861,15.499,5.007c7.153,2.146,10.968-0.238,10.968-0.238l33.62-22.652c11.922-8.107,9.061-1.431,6.199,1.431    c-6.199,6.2-16.452,15.975-25.036,23.844c-3.815,3.338-1.908,6.199-0.238,7.63c6.199,5.246,23.129,15.976,24.082,16.691    c5.037,3.566,14.945,8.699,16.452-2.146c0,0,5.961-37.435,5.961-37.435c1.908-12.637,3.815-24.321,4.053-27.659    C97.307,8.804,88.723,12.142,88.723,12.142z' />
              </svg>
            </a>
          </div>
        </div>

        <div className='footer-section'>
          <h4>Resources</h4>
          <nav className='footer-links'>
            <a href='https://docs.acode.app'>Documentation</a>
            <a href='/plugins'>Plugins</a>
            <a href='/faqs'>FAQs</a>
            <a href='/code-editor-ios'>iPhone &amp; iPad guides</a>
            <a href='https://github.com/acode-foundation/acode'>Source Code</a>
          </nav>
        </div>

        <div className='footer-section'>
          <h4>Company</h4>
          <nav className='footer-links'>
            <a href='https://foxbiz.io'>Foxbiz Software</a>
            <a href='/policy'>Privacy Policy</a>
            <button type='button' data-cookie-settings>
              Cookie settings
            </button>
            <a href='/terms'>Terms of Service</a>
            <a href='/refund'>Refund Policy</a>
            <a href='/delete-account'>Delete account</a>
            <a href='/about'>About Us</a>
            <a href='/contact'>Contact Us</a>
          </nav>
        </div>

        <div className='footer-section'>
          <h4>Featured In</h4>
          <nav className='footer-links'>
            <a href='https://zapier.com/blog/best-code-editor/' target='_blank' rel='noreferrer'>
              Zapier: Best Android Code Editor 2026
            </a>
            <a href='https://www.kdnuggets.com/5-android-apps-for-code-editing' target='_blank' rel='noreferrer'>
              KDnuggets: 5 Android Apps for Code Editing
            </a>
          </nav>
        </div>

        <div className='footer-section'>
          <h4>Powered By</h4>
          <a
            target='_blank'
            className='digitalocean-badge'
            href='https://www.digitalocean.com/?refcode=ddb6c70b077b&utm_campaign=Referral_Invite&utm_medium=Referral_Program&utm_source=badge'
            rel='noreferrer'
          >
            <img height='18' src={digitalOceanLogo} alt='DigitalOcean' />
            <span>DigitalOcean</span>
          </a>
        </div>
      </div>

      <div className='footer-bottom'>
        <p>&copy; {new Date().getFullYear()} Foxbiz Software Pvt. Ltd. All rights reserved.</p>
        <ThemeSwitch />
        <p className='footer-love'>Open source under the MIT License</p>
      </div>
    </footer>

    <label attr-for='user-menu-toggler' className='mask' />
    <div id='user-menu' ref={userMenuRef}>
      <a href='/profile'>
        <span className='icon person' />
        {userName}
      </a>
      <a href='/profile/edit' data-google-vignette='false'>
        <span className='icon create' />
        Edit Profile
      </a>
      <a href='/orders'>
        <span className='icon shopping_cart' />
        My Orders
      </a>
      <a href='/api-keys' data-google-vignette='false'>
        <span className='icon vpn_key' />
        API Keys
      </a>
      <ThemeRow />
      <span className='divider' />
      <a href='/logout' className='danger-text' data-google-vignette='false'>
        <span className='icon logout' />
        Logout
      </a>
    </div>
  </>
);

/**
 * sets account button
 * @param {import('lib/helpers').User} user
 */
export function updateAccountButton(user) {
  updateAdminLink(user);
  /** @type {HTMLElement} */
  let button = null;

  if (!user) {
    button = (
      <a
        href='/login'
        data-google-vignette='false'
        onclick={() => {
          const redirect = safeAccountRedirect(`${location.pathname}${location.search}${location.hash}`);
          if (redirect) getAccountRedirect(redirect);
        }}
      >
        <span className='icon person' />
        Login
      </a>
    );
  } else {
    const avatarUrl = user.avatar_url || gravatar(user.github);

    button = (
      <label
        className='user-avatar'
        attr-for='user-menu-toggler'
        onclick={(e) => {
          const { target } = e;
          const rect = target.getBoundingClientRect();

          userMenuRef.el.style.top = `${rect.bottom}px`;
          userMenuRef.el.style.right = `${window.innerWidth - rect.right}px`;
        }}
      >
        <img src={avatarUrl} alt={user.name} />
      </label>
    );
    userName.value = user.name;
  }

  accountButtonRef.el.replaceWith(button);
  accountButtonRef.el = button;
}

/** Only admins get a link to the admin panel. The server checks every request there as well. */
function updateAdminLink(user) {
  // The admin panel has a header without links.
  const links = siteLinksRef.el;
  if (!links) return;
  const link = links.querySelector('[href="/admin"]');
  if (!user?.isAdmin) link?.remove();
  else if (!link) links.append(<a href='/admin'>Admin</a>);
}

export function addProButton(user) {
  const header = app.get('#main-header');

  if (!header) return;

  const navUser = header.get('nav:last-of-type');

  if (isIOSSource() || isAccountRoute(location.pathname) || isAdminRoute(location.pathname)) {
    navUser?.get('.get-pro-btn')?.remove();
    return;
  }

  if (navUser.get('.get-pro-btn')) return;

  if (!user?.acode_pro && process.env.RAZORPAY_ENABLED) {
    if (navUser) {
      const loginLink = navUser.get('a') || navUser.get('label');
      navUser.insertBefore(
        <a href='/pro' className='get-pro-btn'>
          <span className='icon favorite' /> Get Pro
        </a>,
        loginLink,
      );
    }
  }
}
