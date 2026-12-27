// @vitest-environment jsdom
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from '@babel/core';
import tag from 'html-tag-js';

const { code } = transformSync(fs.readFileSync('client/components/sideTabs/hero.js', 'utf8'), {
  configFile: false,
  babelrc: false,
  presets: [['@babel/preset-env', { targets: { node: 'current' }, modules: 'commonjs' }]],
  plugins: ['html-tag-js/jsx/jsx-to-tag.js', 'html-tag-js/jsx/syntax-parser.js'],
});

let reduced;
let motionOff;
let page;
let frames;
let now;
let titleMoved;
let observers;
let scrollTo;

function load(extra = {}) {
  const module = { exports: {} };
  const dependencies = {
    'lib/efficiency': { isMotionOff: () => motionOff, measureAnimation: vi.fn(), scrollBehavior: () => (reduced ? 'auto' : 'smooth') },
    'lib/glass': { refract: vi.fn() },
    'lib/pageSignal': () => page.signal,
  };
  observers = [];
  class Observer {
    constructor(callback, options) {
      Object.assign(this, { callback, options, observe: vi.fn(), disconnect: vi.fn() });
      observers.push(this);
    }
  }
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected import ${name}`);
      return dependencies[name];
    },
    tag,
    document,
    window: { scrollTo },
    getComputedStyle,
    requestAnimationFrame: (callback) => frames.push(callback),
    cancelAnimationFrame: () => {
      frames = [];
    },
    ResizeObserver: Observer,
    IntersectionObserver: class extends Observer {
      constructor(callback, options) {
        super(callback, options);
        titleMoved = (visible) =>
          callback([
            { isIntersecting: visible > 0, intersectionRatio: visible, boundingClientRect: { top: visible ? 100 : -20 }, rootBounds: { top: 92 } },
          ]);
      }
    },
    ...extra,
  });
  return module.exports;
}

function mount(Hero) {
  const image = tag('img', { src: '/plugin-icon/a' });
  const title = tag('strong', { textContent: 'Lint Kit' });
  const hero = Hero({ image, title });
  document.body.append(tag('style', { textContent: 'strong { font-size: 16px } .side-hero-title { font-size: 14px }' }), image, title, hero);
  observers[0]?.callback();
  return { image, title, hero };
}

/** Draws for this many milliseconds. */
function run(time) {
  for (const end = now + time; now < end && frames.length; ) {
    now += 16;
    frames.shift()(now);
  }
}

const docked = (hero) => Number(hero.style.getPropertyValue('--docked'));

beforeEach(() => {
  reduced = false;
  motionOff = false;
  page = new AbortController();
  frames = [];
  now = 0;
  scrollTo = vi.fn();
});
afterEach(() => document.body.replaceChildren());
// jsdom has no layout.
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 40 });

it('flies to the menu when the title is scrolled away, and back when it returns', () => {
  const { image, title, hero } = mount(load().default);
  titleMoved(1);
  expect(hero.classList.contains('is-shown')).toBe(false);

  titleMoved(0);
  run(100);
  expect(docked(hero)).toBeGreaterThan(0.2);
  expect(docked(hero)).toBeLessThan(0.9);
  expect(['is-shown', 'is-docked'].every((name) => hero.classList.contains(name))).toBe(true);
  expect([image, title].every((original) => original.classList.contains('is-in-hero'))).toBe(true);
  expect(hero.querySelector('.side-hero-picture').style.transform).toContain('scale');
  // The card flies along, around both.
  const surface = hero.querySelector('.side-hero-surface');
  expect(surface.style.transform).toContain('translate');
  expect(Number.parseFloat(surface.style.width)).toBeGreaterThan(0);

  run(2000);
  expect(docked(hero)).toBe(1);
  expect(hero.querySelector('.side-hero-picture').style.transform).toBe('');
  expect(surface.getAttribute('style')).toBeNull();
  // Nothing is drawn while it rests.
  expect(frames).toHaveLength(0);

  titleMoved(1);
  run(2000);
  expect(hero.classList.contains('is-shown')).toBe(false);
  expect(document.querySelector('.is-in-hero')).toBeNull();
});

it('turns around half way without a jump, and ignores the edge of the title', () => {
  const { hero } = mount(load().default);
  titleMoved(1);
  titleMoved(0);
  run(100);
  const before = docked(hero);
  titleMoved(0.2);
  expect(hero.classList.contains('is-docked')).toBe(true);
  titleMoved(1);
  run(16);
  expect(Math.abs(docked(hero) - before)).toBeLessThan(0.2);
  run(2000);
  expect(docked(hero)).toBe(0);
});

it('is in its place at once when the page opens further down', () => {
  const { hero } = mount(load().default);
  titleMoved(0);
  expect(docked(hero)).toBe(1);
  expect(frames).toHaveLength(0);
});

it('also flies with reduced motion, but then goes to the top at once', () => {
  reduced = true;
  const { image, hero } = mount(load().default);
  titleMoved(1);
  titleMoved(0);
  run(60);
  expect(hero.querySelector('.side-hero-picture').style.transform).toContain('scale');
  expect(image.classList.contains('is-in-hero')).toBe(true);
  hero.click();
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
});

it('is in its place at once where animations are off, also when they are turned off on the way', () => {
  const { image, hero } = mount(load().default);
  titleMoved(1);
  titleMoved(0);
  run(60);
  motionOff = true;
  titleMoved(1);
  expect(docked(hero)).toBe(0);
  expect(image.classList.contains('is-in-hero')).toBe(false);
  titleMoved(0);
  expect(docked(hero)).toBe(1);
  expect(hero.classList.contains('is-docked')).toBe(true);
  expect(frames).toHaveLength(0);
});

it('stops with the page, and stays hidden without the observers', () => {
  mount(load().default);
  titleMoved(1);
  titleMoved(0);
  page.abort();
  expect(frames).toHaveLength(0);
  expect(observers.every(({ disconnect }) => disconnect.mock.calls.length)).toBe(true);

  const { hero } = mount(load({ IntersectionObserver: undefined }).default);
  expect(hero.classList.contains('is-shown')).toBe(false);
});

it.each([60, 90, 120, 240])('is at the same place at the same time on a screen with %i Hz', (rate) => {
  const { default: Hero } = load();
  const { hero } = mount(Hero);
  titleMoved(1);
  titleMoved(0);
  const at = {};
  // The first frame starts the time.
  for (let frame = 0; frames.length; frame++) {
    const time = (frame * 1000) / rate;
    frames.shift()(5000 + time);
    at[Math.round(time)] = docked(hero);
  }
  expect(at[100]).toBeCloseTo(travelled(100), 3);
  expect(at[200]).toBeCloseTo(travelled(200), 3);
  const last = Math.max(...Object.keys(at).map(Number));
  expect(last).toBeGreaterThanOrEqual(320);
  expect(last).toBeLessThan(320 + 1000 / rate + 1);

  function travelled(time) {
    const share = time / 320;
    return 1 - (1 - share) ** 4 * (1 + 4 * share);
  }
});

it('takes as long when frames are dropped', () => {
  const { hero } = mount(load().default);
  titleMoved(1);
  titleMoved(0);
  frames.shift()(1000);
  frames.shift()(1200);
  expect(docked(hero)).toBeGreaterThan(0.9);
  frames.shift()(1320);
  expect(docked(hero)).toBe(1);
  expect(frames).toHaveLength(0);
});

it('never goes past the ends, wherever it turns around', () => {
  const { travel } = load();
  for (let turn = 0; turn <= 1; turn += 0.05) {
    const state = travel({ position: 0, speed: 0 }, 1, turn);
    const back = Array.from({ length: 101 }, (_, share) => travel(state, 0, share / 100).position);
    expect(back[0]).toBeCloseTo(state.position, 10);
    expect(Math.min(...back)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...back)).toBeLessThanOrEqual(1);
    expect(back.at(-1)).toBe(0);
  }
});
