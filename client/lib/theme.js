/**
 * The theme of the site, as `<html data-theme="light|dark">` (the colors are in main.scss). It follows the device until
 * someone chooses one. A script in the head of server/index.hbs and server/landing.hbs sets it before the page is drawn.
 */
const STORAGE_KEY = 'theme';
const EVENT = 'themechange';
/** The colors of the browser's own bars. */
export const BAR_COLORS = { light: '#f5f5f6', dark: '#101011' };
const colors = new Map();
/** What was chosen on this page and could not be stored. */
let unsaved = null;

/** Follows the device and the other tabs of the site. */
export function setupTheme() {
  apply();
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', apply);
  window.addEventListener('storage', ({ key }) => {
    if (key === STORAGE_KEY || key === null) apply();
  });
}

/** @returns {'system' | 'light' | 'dark'} What was chosen */
export function getThemeChoice() {
  let choice = unsaved;
  try {
    choice ??= localStorage.getItem(STORAGE_KEY);
  } catch {
    /* It follows the device then. */
  }
  return choice === 'light' || choice === 'dark' ? choice : 'system';
}

/** @param {'system' | 'light' | 'dark'} choice */
export function chooseTheme(choice) {
  try {
    if (choice === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, choice);
    unsaved = null;
  } catch {
    unsaved = choice;
  }
  apply();
}

export function isLight() {
  return document.documentElement.dataset.theme === 'light';
}

/** @param {() => void} listener @returns {() => void} Stops it */
export function onThemeChange(listener) {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

/** The value of a color for a canvas, which can't use custom properties. @param {string} name Such as `--page-muted` */
export function themeColor(name) {
  if (!colors.has(name)) colors.set(name, getComputedStyle(document.documentElement).getPropertyValue(name).trim());
  return colors.get(name);
}

function apply() {
  const choice = getThemeChoice();
  const light = choice === 'light' || (choice === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
  const theme = light ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR_COLORS[theme]);
  colors.clear();
  window.dispatchEvent(new Event(EVENT));
}
