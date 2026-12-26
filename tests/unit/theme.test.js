// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

const read = (file) => fs.readFileSync(file, 'utf8');
const styles = fs
  .readdirSync('client', { recursive: true })
  .filter((file) => file.endsWith('.scss') && !file.startsWith(`res${path.sep}`))
  .map((file) => path.join('client', file));

let device;
let theme;

beforeEach(async () => {
  localStorage.clear();
  document.head.innerHTML = '<meta name="theme-color" content="">';
  const listeners = [];
  device = {
    matches: false,
    addEventListener: (_type, listener) => listeners.push(listener),
    change(light) {
      device.matches = light;
      for (const listener of listeners) listener({ matches: light });
    },
  };
  window.matchMedia = () => device;
  vi.resetModules();
  theme = await import('../../client/lib/theme');
});

const shown = () => [document.documentElement.dataset.theme, document.querySelector('meta').content];

it('follows the device until a theme is chosen', () => {
  theme.setupTheme();
  expect(shown()).toEqual(['dark', theme.BAR_COLORS.dark]);
  device.change(true);
  expect(shown()).toEqual(['light', theme.BAR_COLORS.light]);

  theme.chooseTheme('dark');
  expect(shown()[0]).toBe('dark');
  device.change(false);
  device.change(true);
  expect(shown()[0]).toBe('dark');

  theme.chooseTheme('system');
  expect(shown()[0]).toBe('light');
  expect(localStorage.getItem('theme')).toBe(null);
});

it('tells listeners once per change, until they stop', () => {
  theme.setupTheme();
  const listener = vi.fn();
  const stop = theme.onThemeChange(listener);
  theme.chooseTheme('light');
  expect(listener).toHaveBeenCalledTimes(1);
  stop();
  theme.chooseTheme('dark');
  expect(listener).toHaveBeenCalledTimes(1);
});

it('keeps a choice for the page where storage is not allowed', () => {
  const blocked = () => {
    throw new Error('blocked');
  };
  const spies = ['getItem', 'setItem', 'removeItem'].map((name) => vi.spyOn(Storage.prototype, name).mockImplementation(blocked));
  theme.setupTheme();
  theme.chooseTheme('light');
  expect(shown()[0]).toBe('light');
  expect(theme.getThemeChoice()).toBe('light');
  for (const spy of spies) spy.mockRestore();
});

it('keeps a choice for the page where storage is full, until one can be stored', () => {
  localStorage.setItem('theme', 'light');
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('full');
  });
  theme.setupTheme();
  theme.chooseTheme('dark');
  expect(shown()[0]).toBe('dark');
  expect(theme.getThemeChoice()).toBe('dark');
  spy.mockRestore();
  theme.chooseTheme('light');
  localStorage.setItem('theme', 'dark');
  expect(theme.getThemeChoice()).toBe('dark');
});

it('is set by the same script in both templates before the page is drawn', () => {
  const [index, landing] = ['server/index.hbs', 'server/landing.hbs'].map(
    (file) => read(file).match(/<script>([\s\S]*?dataset\.theme[\s\S]*?)<\/script>/)[1],
  );
  expect(landing).toBe(index);
  for (const [choice, light, expected] of [
    [null, true, 'light'],
    [null, false, 'dark'],
    ['dark', true, 'dark'],
    ['light', false, 'light'],
  ]) {
    localStorage.clear();
    if (choice) localStorage.setItem('theme', choice);
    device.matches = light;
    new Function(index)();
    expect(shown()).toEqual([expected, theme.BAR_COLORS[expected]]);
  }
});

it('uses no translucent white in styles, because it would be invisible in the light theme', () => {
  const found = [];
  for (const file of styles) {
    // The colors of both themes, glass included, are at the start of main.scss.
    const text = file.endsWith(path.join('client', 'main.scss'))
      ? read(file).slice(read(file).indexOf('@media (prefers-reduced-motion'))
      : read(file);
    for (const line of text.split('\n')) {
      if (/^\s*(--|\/\/)/.test(line)) continue;
      if (/rgba\(\s*(255,\s*255,\s*255|241,\s*242,\s*244)/.test(line) && !file.includes('markdown')) found.push(`${file}: ${line.trim()}`);
    }
  }
  expect(found).toEqual([]);
});
