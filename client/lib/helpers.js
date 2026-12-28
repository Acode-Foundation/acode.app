import userImage from 'res/user.svg';
import { withAccountRedirect } from './appSource';

/**
 * @typedef {object} User
 * @property {number} [x]
 * @property {number} id
 * @property {string} name
 * @property {string} role
 * @property {string} email
 * @property {string} [github]
 * @property {string} [website]
 * @property {number} verified
 * @property {number} threshold
 * @property {number} acode_pro
 * @property {string} [linkedin]
 * @property {string} [github_id]
 * @property {string} [google_id]
 * @property {boolean} [apple_id]
 * @property {string} [avatar_url]
 * @property {string} [pro_purchased_at]
 * @property {'github' | 'google' | 'apple' | 'email'} primary_auth
 * @property {string} created_at
 * @property {string} updated_at
 * @property {boolean} isAdmin
 */

/** @type {User} */
let loggedInUser = null;
let loggedInUserRequest = null;
let loggedInUserExpiresAt = 0;

const on = {
  showloading: [],
  hideloading: [],
};
let eventTimeout = null;

export function attachListener(event, callback) {
  on[event].push(callback);
}

export function detachListener(event, callback) {
  on[event] = on[event].filter((cb) => cb !== callback);
}

export function showLoading() {
  document.body.classList.add('loading');
  if (eventTimeout) {
    clearTimeout(eventTimeout);
    return;
  }

  for (const cb of Array.from(on.showloading)) {
    cb();
  }
}

export function hideLoading() {
  document.body.classList.remove('loading');
  eventTimeout = setTimeout(() => {
    eventTimeout = null;
    for (const cb of Array.from(on.hideloading)) {
      cb();
    }
  }, 500);
}

export function capitalize(string) {
  return string.charAt(0).toUpperCase() + string.slice(1);
}

/**
 * Force bypasses the completed-result cache; concurrent callers share a pending lookup.
 * @returns {Promise<User>}
 */
export async function getLoggedInUser({ force = false } = {}) {
  if (!force && Date.now() < loggedInUserExpiresAt) {
    return loggedInUser;
  }

  if (!loggedInUserRequest) {
    const request = fetch('/api/login')
      .then((res) => res.json())
      .then((user) => {
        // Logout can invalidate a lookup while it is still in flight.
        if (loggedInUserRequest !== request) return null;
        loggedInUser = user.error ? null : user;
        loggedInUserExpiresAt = Date.now() + 5 * 1000;
        return loggedInUser;
      })
      .finally(() => {
        if (loggedInUserRequest === request) loggedInUserRequest = null;
      });
    loggedInUserRequest = request;
  }

  return loggedInUserRequest;
}

export function invalidateLoggedInUser() {
  loggedInUser = null;
  loggedInUserExpiresAt = 0;
  loggedInUserRequest = null;
}

/**
 *
 * @param {HTMLElement} el
 * @param {Text} [errorText]
 * @param {Text} [successText]
 * @param {Text} [buttonText]
 */
export function loadingStart(el, errorText, successText, buttonText) {
  const button = el.get('button[type=submit]');
  button.classList.add('loading');
  button.disabled = true;

  if (errorText) {
    errorText.value = '';
  }
  if (successText) {
    successText.value = '';
  }
  if (buttonText) {
    buttonText.value = 'Loading...';
    return;
  }

  button.textContent = 'Loading...';
}

/**
 *
 * @param {HTMLElement} el
 * @param {string || Text} buttonText
 * @param {string} buttonTextValue
 */
export function loadingEnd(el, buttonText, buttonTextValue) {
  const button = el.get('button[type=submit]');
  button.classList.remove('loading');
  button.disabled = false;
  if (typeof buttonText === 'string') {
    button.textContent = buttonText;
    return;
  }

  buttonText.value = buttonTextValue;
}

export function gravatar(github) {
  if (github) {
    return `https://avatars.githubusercontent.com/${github}`;
  }

  return userImage;
}

/**
 * Calculate rating
 * @param {number} votesUp
 * @param {number} votesDown
 * @returns
 */
export function calcRating(votesUp, votesDown) {
  return !votesUp && !votesDown ? 'Unrated' : `${Math.round((votesUp / (votesDown + votesUp)) * 100)}%`;
}

/**
 * @param {string} url
 * @param {string} redirect
 *
 * @example ```js
 * withRedirect('/login', '/profile') // '/login?redirect=%2Fprofile'
 * ```
 */
export function withRedirect(url, redirect) {
  return withAccountRedirect(url, redirect);
}

/**
 * Download a file without leaving the page; throws the server's error instead.
 * @param {string} url
 * @param {string} [hash] SHA-256 the file must have, for a page that shows details of exactly this file
 */
export async function downloadFile(url, hash) {
  const res = await fetch(url);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Download failed (${res.status})`);
  }

  const name = /filename="?([^";]+)"?/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'download.zip';
  const blob = await res.blob();
  if (hash) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    if ([...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') !== hash) {
      throw new Error('The file has changed since this page was opened. Reload the page and try again.');
    }
  }
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}
