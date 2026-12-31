import 'html-tag-js/dist/polyfill';

import './main.scss';
import './common.scss';
import 'components/ui/style.scss';
import 'components/ui/board.scss';
import 'res/icons/style.css';

import pageSkeleton from 'components/ui/pageSkeleton';
import setupEfficiency from 'lib/efficiency';
import setupGlass, { refract } from 'lib/glass';
import { setupHeaderTitle } from 'lib/headerTitle';
import { getLoggedInUser, hideLoading, invalidateLoggedInUser, showLoading } from 'lib/helpers';
import { applyRouteMetadata } from 'lib/pageMetadata';
import Router from 'lib/Router';
import { setupTheme } from 'lib/theme';
import View, { addProButton, updateAccountButton } from './main.view';

/** When the page was last reloaded because its files were gone. */
const RELOAD_KEY = 'chunk-reload';

document.addEventListener('DOMContentLoaded', () => {
  showLoading();
  setupTheme();
  setupEfficiency();
  setupGlass(document);
  let initialDetail = app.querySelector('.public-detail');
  app.content = (
    <View
      appName='Acode'
      routes={[
        { href: '/faqs', text: 'FAQs' },
        { href: 'https://docs.acode.app', text: 'Docs' },
        { href: '/plugins', text: 'Plugins' },
        { href: '/sponsors', text: 'Sponsors' },
        { href: 'https://academy.acode.app', text: 'Learn' },
      ]}
    />
  );

  setupHeaderTitle(app.get('#main-header'));
  // The background of the header takes the filter over.
  refract(app.get('#main-header'));
  refract(app.get('#user-menu'));

  document.addEventListener('scroll', () => app.classList.toggle('scrolled', window.scrollY > 0), { passive: true });
  // Pages load their content after they open, so the browser can't know where to scroll.
  if (window.history) window.history.scrollRestoration = 'manual';
  // Render routes as soon as the DOM is ready. Ads, images, and account lookup
  // must not delay public content until the window load event.
  getLoggedInUser()
    .then((user) => {
      updateAccountButton(user);
      addProButton(user);
    })
    .catch((error) => {
      console.error('Failed to load account controls:', error);
      updateAccountButton();
      addProButton();
    });

  const main = app.get('main');
  // A plugin has its menu around what the server sent of it.
  if (initialDetail?.querySelector('.plugin-preview-heading')) main.content = pageSkeleton(window.location.pathname, initialDetail);
  else if (initialDetail) main.append(initialDetail);
  else main.content = pageSkeleton(window.location.pathname);

  Router.add('/admin', (_params, queries) => loadModule('admin', { queries }));
  Router.add('/add-payment-method/:mode?', (params) => loadModule('addPaymentMethod', params));
  Router.add('/faqs/:qHash?', (params) => loadModule('FAQs', params));
  Router.add('/docs/run-python', () => window.location.replace('https://docs.acode.app/tutorials/python-language-server'));
  Router.add('/policy', () => loadModule('privacyPolicy'));
  Router.add('/terms', () => loadModule('termsOfService'));
  Router.add('/refund', () => loadModule('refundPolicy'));
  Router.add('/delete-account', () => loadModule('deleteAccount'));
  Router.add('/contact', () => loadModule('contactUs'));
  Router.add('/about', () => loadModule('aboutUs'));

  if (process.env.RAZORPAY_ENABLED) {
    Router.add('/pro', (_params, query) => loadModule('pro', query));
    Router.add('/sponsors', (_params, query) => loadModule('sponsors', query));
    Router.add('/become-sponsor', (_params, query) => loadModule('becomeSponsor', query));
  }

  Router.add('/login', (_params, query) => loadModule('login', query));
  Router.add('/plugins', (_params, query) => loadModule('plugins', query));
  Router.add('/logout', logout);
  Router.add('/register', (_params, query) => loadModule('account', query));
  Router.add('/change-password', (_params, query) => loadModule('changePassword', query));
  Router.add('/api-keys', () => loadModule('apiKeys'));
  Router.add('/link-pro', () => loadModule('linkPro'));
  Router.add('/transfer-plugin', (_params, query) => loadModule('transferPlugin', query));
  Router.add('/publish', (_params, query) => loadModule('publishPlugin', query));
  Router.add('/plugin/:id/:section?', (params, queries) => loadModule('plugin', { ...params, ...queries }));
  Router.add('/user/:userId?', () => Router.loadUrl(window.location.pathname.replace('/user', '/profile') + window.location.search));
  Router.add('/profile/edit', () => loadModule('account', { mode: 'edit' }));
  Router.add('/profile/:userId?', (params) => loadModule('user', params));
  Router.add('/earnings', (_params, query) => loadModule('earnings', query));
  Router.add('/update-plugin-editor/:id', (params) => loadModule('updatePluginEditor', params));
  Router.add('/orders', () => loadModule('orders'));

  // Server will redirect to respected provider
  Router.add('/oauth/*', () => window.location.reload());

  Router.add('/:filename(index.html?)?', () => loadModule('home'));

  Router.add('*', async () => {
    const path = window.location.pathname;
    // The `navigate` listener below shows a skeleton after this.
    await null;
    if (window.location.pathname !== path) return;
    hideLoading();
    main.content = (
      <section id='not-found'>
        <div className='page-head'>
          <h1>Page not found</h1>
          <p>There is nothing at {path}.</p>
        </div>
        <a href='/'>Go to the home page</a>
      </section>
    );
  });

  if (!initialDetail) applyRouteMetadata(window.location.pathname);
  Router.listen();
  Router.on('navigate', () => applyRouteMetadata(window.location.pathname));

  Router.on('navigate', (path) => {
    const navMenuToggler = tag.get('#nav-menu-toggler');
    const userMenuToggler = tag.get('#user-menu-toggler');
    if (navMenuToggler?.checked) {
      navMenuToggler.checked = false;
    }
    if (userMenuToggler.checked) {
      userMenuToggler.checked = false;
    }
    main.content = pageSkeleton(path);
    window.scrollTo(0, 0);
  });

  async function loadModule(module, props = {}) {
    const detail = initialDetail;
    initialDetail = null;
    const path = window.location.pathname;
    showLoading();
    try {
      const { default: Module } = await import(`./pages/${module}`);
      if (window.location.pathname !== path) return;
      const page = await (<Module {...props} initialDetail={detail} />);
      if (window.location.pathname !== path) return;
      if (page?.parentNode !== main) main.content = page;
      // Not before, because most pages fetch what they show first.
      hideLoading();
    } catch (error) {
      if (window.location.pathname !== path) return;
      if (!detail && (await reloadForNewVersion(error))) return;
      if (window.location.pathname !== path) return;
      hideLoading();
      if (detail?.isConnected) {
        if (detail.parentNode !== main) main.content = detail;
      } else {
        main.content =
          module === 'plugin' ? (
            <div className='error'>
              Unable to load plugin. <a href='/plugins'>All plugins</a>
            </div>
          ) : (
            <div className='error'>Unable to load this page. Please reload to try again.</div>
          );
      }
      console.error('Could not load the interactive page', error);
    } finally {
      detail?.querySelector('.plugin-preview-body')?.removeAttribute('hidden');
    }
  }

  /**
   * After a deploy, a tab that was open for longer than the old files are kept (dev/buildOutput.cjs) can't load other pages.
   * The page before is gone already, so a reload loses nothing. Only once a minute, in case the file is really missing.
   * @returns {Promise<boolean>} Whether the page is reloaded
   */
  async function reloadForNewVersion(error) {
    if (error?.name !== 'ChunkLoadError' || !error.request) return false;
    const path = window.location.pathname;
    try {
      // Without a storage it could go on forever.
      if (Date.now() - Number(sessionStorage.getItem(RELOAD_KEY)) < 60 * 1000) return false;
      // The error is the same when the connection failed, and then a reload would leave the site for an error of the browser.
      const { status } = await fetch(error.request, { method: 'HEAD', cache: 'no-store' });
      if (status !== 404 || window.location.pathname !== path) return false;
      sessionStorage.setItem(RELOAD_KEY, Date.now());
    } catch {
      return false;
    }
    window.location.reload();
    return true;
  }

  async function logout() {
    const path = window.location.pathname;
    showLoading();
    try {
      const res = await fetch('/api/login', { method: 'DELETE' });
      if (!res.ok) throw new Error(`Logout failed (HTTP ${res.status})`);
    } catch (error) {
      if (window.location.pathname === path) {
        hideLoading();
        main.content = <div className='error'>Couldn’t log out. Reload to try again.</div>;
      }
      console.error('Could not log out', error);
      return;
    }

    sessionStorage.clear();
    invalidateLoggedInUser();
    updateAccountButton();
    addProButton();
    if (window.location.pathname !== path) return;
    hideLoading();
    if (window.history.length > 1) {
      window.history.go(-1);
    } else {
      window.location = '/';
    }
  }
});
