import { isAccountRoute, isAdFreeRoute, isAdminRoute } from '../../shared/adPolicy';
import landingPages from '../../shared/landingPages.json';
import { withAppSource } from './appSource';

class Router {
  #accountDocument = isAccountRoute(location.pathname);
  #adminDocument = isAdminRoute(location.pathname);
  #thisSite = new RegExp(`(^https?://(www.)?${location.hostname}(/.*)?)|(^/)`);
  #customEvent = new CustomEvent('locationchange');
  #routes = {};
  #beforeNavigate = {};
  #lastPath = '/';
  #on = {
    navigate: [],
  };
  #allCallbacks = [];
  #currentUrl = '';

  constructor() {
    this.reload = this.reload.bind(this);
    this.navigate = this.navigate.bind(this);
    this.add = this.add.bind(this);
    this.listen = this.listen.bind(this);
    this.on = this.on.bind(this);
    this.off = this.off.bind(this);
    this.use = this.use.bind(this);
    this.loadUrl = this.loadUrl.bind(this);
  }

  /**
   * @typedef {(
   * params: Map<string, string>,
   * queries: Map<string, string>
   * ) => void} NavigationCallback
   */

  /**
   * Add route to router
   * @param {string} path path to listen
   * @param {NavigationCallback} callback callback to call when path is matched
   */
  add(path, callback) {
    this.#routes[path] = callback;
  }

  /**
   * Navigate to given path
   * @param {string} url
   */
  navigate(url) {
    const { location } = window;
    url = (typeof url === 'string' ? url : location.pathname).split(/[?#]/, 1)[0];
    if (this.#needsReload(url)) {
      location.reload();
      return;
    }
    this.#announceRoute();
    url = url.toLowerCase();
    const allCallbacks = [];
    this.#currentUrl = url;

    for (const path in this.#beforeNavigate) {
      if (url.startsWith(path)) {
        const callbacks = this.#beforeNavigate[path];
        if (Array.isArray(callbacks)) {
          allCallbacks.push(...callbacks);
        }
      }
    }

    allCallbacks.push((currUrl, _next, forceParams) => {
      this.#navigate(currUrl, forceParams);
    });

    this.#allCallbacks = [...allCallbacks];
    this.#callWithNext(allCallbacks, url);
  }

  /**
   * Load url, this method calls the added callbacks
   * @param {string} url
   * @param {Map<string, string>} forceParams
   */
  #navigate(url, forceParams) {
    const routes = Object.keys(this.#routes);

    for (let i = 0; i < routes.length; ++i) {
      const path = routes[i];
      try {
        const route = this.#routes[path];
        const [params, queries] = this.#execRoute(path, url);
        const changed = this.#lastPath !== path;
        this.#lastPath = path;
        route(forceParams ?? params, queries);

        for (const listener of Array.from(this.#on.navigate)) {
          listener(url, changed);
        }
        break;
      } catch (_error) {
        // not matched
      }
    }
  }

  /**
   * Add listener for navigate event
   */
  listen() {
    const { location } = window;
    this.navigate(location.pathname);
    document.addEventListener('locationchange', () => this.navigate());
    document.body.addEventListener('click', this.#listenForAnchor.bind(this));
    window.addEventListener('popstate', () => {
      document.dispatchEvent(this.#customEvent);
    });
  }

  /**
   * Add event listener
   * @param {'navigate'} event
   * @param {function(string):void} callback
   */
  on(event, callback) {
    if (event in this.#on) {
      this.#on[event].push(callback);
    }
  }

  /**
   * Removes event listener
   * @param {'navigate'} event
   * @param {function(string):void} callback
   */
  off(event, callback) {
    if (event in this.#on) {
      this.#on[event].splice(this.#on[event].indexOf(callback), 1);
    }
  }

  /**
   *
   * @param {import('./RouterExtension').default} router
   */
  use(router) {
    const { routes, beforeNavigateCallbacks } = router;
    for (const path in routes) {
      this.add(path, routes[path]);
    }

    for (const { path, callback } of beforeNavigateCallbacks) {
      if (!this.#beforeNavigate[path]) this.#beforeNavigate[path] = [];
      this.#beforeNavigate[path].push(callback);
    }
  }

  /**
   * Recursively call callbacks when one of them calls next
   * @param {Array<any>} callbacks
   * @param {string} url
   * @param {Map<string, string>} forceParams
   */
  // eslint-disable-next-line class-methods-use-this
  #callWithNext(callbacks, url, forceParams) {
    const callback = callbacks.shift();
    if (callback) {
      callback(url, next, forceParams);
    }

    function next() {
      this.#callWithNext(callbacks, url, forceParams);
    }
  }

  /**
   * Test if given path matches the given route
   * @param {string} route route to be tested on
   * @param {string} path path to test
   */
  // eslint-disable-next-line class-methods-use-this
  #execRoute(route, path) {
    // if path starts with : then it is a param
    // if param ends with ? then it is optional
    // if param pattern is 'param(path1|path2)' then value can be path1 or path2
    // if param pattern is 'param(path1|path2)?' then value can be path1 or path2 or empty
    // if route is * then it is a wildcard
    const queryString = window.location.search.substring(1);

    const params = {};
    const queries = {};
    const routeSegments = route.split('/');
    const pathSegments = path.split('/');

    for (const query of queryString.split('&')) {
      const [key, value] = query.split('=');
      queries[decodeURIComponent(key)] = decodeURIComponent(value);
    }

    const len = Math.max(routeSegments.length, pathSegments.length);

    for (let i = 0; i < len; ++i) {
      const routeSegment = routeSegments[i];
      const pathSegment = pathSegments[i];

      if (routeSegment === undefined) {
        return null;
      }

      if (routeSegment === '*') {
        return [params, queries]; // wildcard
      }

      if (routeSegment.startsWith(':')) {
        const IS_OPTIONAL = routeSegment.endsWith('?');
        const IS_ALLOWED = IS_OPTIONAL && !pathSegment;
        const cleanRouteSegment = IS_OPTIONAL ? routeSegment.slice(1, -1) : routeSegment.slice(1);
        const key = cleanRouteSegment.replace(/\(.*\)$/, '');
        const execValue = /\((.+)\)/.exec(cleanRouteSegment);
        if (Array.isArray(execValue)) {
          const regex = new RegExp(execValue[1]);
          if (IS_ALLOWED || regex.test(pathSegment)) {
            params[key] = pathSegment;
          } else {
            return null;
          }
        } else if (IS_ALLOWED || pathSegment) {
          params[key] = pathSegment;
        } else {
          return null;
        }
      } else if (routeSegment !== pathSegment) {
        return null;
      }
    }
    return [params, queries];
  }

  /**
   * Listens for click event on anchor tag
   * @param {MouseEvent} e
   * @returns
   */
  #listenForAnchor(e) {
    let $el = e.target;

    if (!($el instanceof HTMLAnchorElement)) {
      $el = $el.closest('a');
      if (!$el) return;
    }
    if ($el.target === '_blank') return;

    const href = $el.getAttribute('href');
    if (href.startsWith('acode://')) return;

    e.preventDefault();
    this.loadUrl(href);
  }

  /**
   * Navigate to given url
   * @param {string} href
   */
  loadUrl(href) {
    href = withAppSource(href);
    const { location, history } = window;
    if (!this.#thisSite.test(href) || landingPages.includes(new URL(href, location.href).pathname.replace(/^\/|\/$/g, ''))) {
      window.location.href = href;
      return;
    }

    const currentUrl = location.pathname + location.search;
    if (href !== currentUrl) {
      history.pushState(history.state, document.title, href);
      this.navigate();
    }
  }

  /**
   * Reload current page
   * @param {Map<string, string>} [forceParams] params to force
   */
  reload(forceParams = null) {
    const callbacks = [...this.#allCallbacks];
    this.#callWithNext(callbacks, this.#currentUrl, forceParams);
  }

  // eslint-disable-next-line class-methods-use-this
  setUrl(path) {
    path = withAppSource(path);
    const { history } = window;
    history.pushState(history.state, document.title, path);
    if (this.#needsReload(location.pathname)) location.reload();
    else this.#announceRoute();
  }

  /**
   * Most pages open without a reload. Only these need a new document:
   * - Account and admin pages, when entering or leaving them. They have another header, and passwords and API keys are
   *   entered there.
   * - An ad-free page, when the ad SDK is on this one. It can't be unloaded and may add ads on its own.
   * @param {string} pathname
   */
  #needsReload(pathname) {
    if (isAccountRoute(pathname) !== this.#accountDocument || isAdminRoute(pathname) !== this.#adminDocument) return true;
    return isAdFreeRoute(pathname) && Boolean(document.querySelector('script[src*="adsbygoogle"]'));
  }

  /** Tells consent.js, a bundle of its own, that the page may have other rules for ads. */
  #announceRoute() {
    document.dispatchEvent(new CustomEvent('routechange'));
  }
}

export default new Router();
