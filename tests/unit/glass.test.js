import { isEfficient } from '../../client/lib/efficiency';
import setupGlass, { bend, glassLevel, isHighEnd, isSlow } from '../../client/lib/glass';

const device = ({ navigator = {}, media = '', supports = true, storage = null, efficient = false } = {}) =>
  glassLevel({
    navigator: { hardwareConcurrency: 8, ...navigator },
    matchMedia: (query) => ({ matches: media !== '' && query.includes(media) }),
    CSS: { supports: () => supports },
    storage,
    efficient,
  });

it('blurs only where that is fast enough', () => {
  expect(device()).toBe('blur');
  expect(device({ navigator: { connection: { saveData: true } } })).toBe('light');
  expect(device({ supports: false })).toBe('light');
  expect(device({ storage: 'light' })).toBe('light');
});

it('is flat in the efficiency mode', () => {
  expect(device({ efficient: true })).toBe('');
  expect(device({ efficient: true, media: 'reduced-transparency' })).toBe('');
});

it('is frosted for people who asked for less transparency, and flat for more contrast', () => {
  expect(device({ media: 'reduced-transparency' })).toBe('frost');
  expect(device({ media: 'contrast' })).toBe('');
});

it('needs many slow frames, not one', () => {
  expect(isSlow([...new Array(59).fill(16), 300])).toBe(false);
  expect(isSlow([...new Array(45).fill(16), ...new Array(15).fill(50)])).toBe(true);
  expect(isSlow([50, 50])).toBe(false);
  // 30 frames a second, to save energy.
  expect(isSlow(new Array(60).fill(35))).toBe(false);
});

it('notices frames that are skipped between others, but not a screen with fewer frames', () => {
  const repeat = (times, length = 90) => Array.from({ length }, (_, index) => times[index % times.length]);
  expect(isSlow(repeat([16.7, 33.3]))).toBe(true);
  expect(isSlow(repeat([16.7, 33.3, 33.3]))).toBe(true);
  expect(isSlow(repeat([8.3, 8.3, 33.3]))).toBe(true);
  // One of five, energy saving, and a screen that changes between 120 and 60 Hz.
  expect(isSlow(repeat([16.7, 16.7, 16.7, 16.7, 33.3]))).toBe(false);
  expect(isSlow(repeat([33.3]))).toBe(false);
  expect(isSlow(repeat([8.3, 16.7]))).toBe(false);
});

it('bends only the rim, towards the middle', () => {
  expect(bend(0, 0, 100, 30, 20, 10)).toEqual([0, 0]);
  const [x, y] = bend(99.5, 0, 100, 30, 20, 10);
  expect(x).toBeLessThan(-0.8);
  expect(Math.abs(y)).toBe(0);
});

it('blurs cards only on high-end devices', () => {
  expect(isHighEnd({ deviceMemory: 8, hardwareConcurrency: 10 })).toBe(true);
  expect(isHighEnd({ hardwareConcurrency: 8 })).toBe(true);
  expect(isHighEnd({ deviceMemory: 4, hardwareConcurrency: 8 })).toBe(false);
  expect(isHighEnd({ deviceMemory: 8, hardwareConcurrency: 6 })).toBe(false);
});

it('keeps less glass without a storage, and does not blame a flat page for frames with glass', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const glass = await import('../../client/lib/glass');
  const efficiency = await import('../../client/lib/efficiency');
  const dataset = {};
  const next = [];
  let now = 0;
  const battery = Object.assign(new EventTarget(), { level: 0.5, charging: false });
  const blocked = () => {
    throw new Error('Blocked');
  };
  const storage = { getItem: blocked, setItem: vi.fn(blocked), removeItem: blocked };
  const navigator = { hardwareConcurrency: 8, getBattery: async () => battery };
  const window = Object.assign(new EventTarget(), {
    navigator,
    matchMedia: () => ({ matches: false }),
    CSS: { supports: () => true },
    sessionStorage: storage,
    localStorage: storage,
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', navigator);
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('document', {
    documentElement: {
      dataset,
      removeAttribute: (name) => Reflect.deleteProperty(dataset, { 'data-glass-cards': 'glassCards' }[name] || name.slice(5)),
    },
    addEventListener: vi.fn(),
    querySelectorAll: () => [],
  });
  vi.stubGlobal('requestAnimationFrame', (callback) => next.push(callback));
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const scroller = new EventTarget();
  const scrollSlowly = (frames) => {
    for (let i = 0; i < frames; i++) {
      scroller.dispatchEvent(new Event('scroll'));
      now += 60;
      next.shift()?.(now);
    }
  };
  const setLevel = (level) => {
    battery.level = level;
    battery.dispatchEvent(new Event('levelchange'));
  };
  efficiency.default();
  glass.default(scroller);
  await vi.advanceTimersByTimeAsync(3000);
  scrollSlowly(122);
  expect(dataset).toEqual({ glass: 'light' });
  // Most of the frames that it takes.
  scrollSlowly(55);
  setLevel(0.1);
  scrollSlowly(30);
  expect(dataset).toEqual({ efficiency: '', motion: 'off' });
  setLevel(0.9);
  expect(dataset).toEqual({ glass: 'light' });
  expect(storage.setItem).not.toHaveBeenCalledWith('slow-frames', '1');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('takes the blur of cards away first when scrolling is slow, and then the rest, and turns the efficiency mode on at last', () => {
  vi.useFakeTimers();
  const dataset = {};
  const stored = new Map();
  const next = [];
  let now = 0;
  const window = Object.assign(new EventTarget(), {
    navigator: { hardwareConcurrency: 8 },
    matchMedia: () => ({ matches: false }),
    CSS: { supports: () => true },
    sessionStorage: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', window.navigator);
  vi.stubGlobal('document', {
    documentElement: {
      dataset,
      removeAttribute: (name) =>
        Reflect.deleteProperty(
          dataset,
          name.slice(5).replace(/-(.)/g, (_match, letter) => letter.toUpperCase()),
        ),
    },
    querySelectorAll: () => [],
  });
  vi.stubGlobal('sessionStorage', window.sessionStorage);
  vi.stubGlobal('requestAnimationFrame', (callback) => next.push(callback));
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const scroller = new EventTarget();
  const scrollSlowly = (frames) => {
    for (let i = 0; i < frames; i++) {
      scroller.dispatchEvent(new Event('scroll'));
      now += 60;
      next.shift()?.(now);
    }
  };
  setupGlass(scroller);
  vi.advanceTimersByTime(3000);
  expect(dataset).toEqual({ glass: 'blur', glassCards: '' });
  scrollSlowly(62);
  expect(dataset).toEqual({ glass: 'blur' });
  expect([...stored.values()]).toEqual(['bars']);
  scrollSlowly(62);
  expect(dataset).toEqual({ glass: 'light' });
  expect([...stored.values()]).toEqual(['light']);
  expect(isEfficient()).toBe(false);
  scrollSlowly(62);
  expect(isEfficient()).toBe(true);
  expect(dataset).toEqual({ efficiency: '', motion: 'off' });
  expect(Object.fromEntries(stored)).toEqual({ 'glass-level': 'light', 'slow-frames': '1' });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
