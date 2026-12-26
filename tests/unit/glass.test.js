import setupGlass, { bend, glassLevel, isHighEnd, isSlow } from '../../client/lib/glass';

const device = ({ navigator = {}, media = '', supports = true, storage = null } = {}) =>
  glassLevel({
    navigator: { hardwareConcurrency: 8, ...navigator },
    matchMedia: (query) => ({ matches: media !== '' && query.includes(media) }),
    CSS: { supports: () => supports },
    storage,
  });

it('blurs only where that is fast enough', () => {
  expect(device()).toBe('blur');
  expect(device({ navigator: { deviceMemory: 2 } })).toBe('light');
  expect(device({ navigator: { hardwareConcurrency: 2 } })).toBe('light');
  expect(device({ navigator: { connection: { saveData: true } } })).toBe('light');
  expect(device({ supports: false })).toBe('light');
  expect(device({ storage: 'light' })).toBe('light');
});

it('is frosted for people who asked for less transparency, and flat for more contrast', () => {
  expect(device({ media: 'reduced-transparency' })).toBe('frost');
  expect(device({ media: 'reduced-transparency', navigator: { deviceMemory: 2 } })).toBe('light');
  expect(device({ media: 'contrast' })).toBe('');
});

it('needs many slow frames, not one', () => {
  expect(isSlow([...new Array(59).fill(16), 300])).toBe(false);
  expect(isSlow([...new Array(45).fill(16), ...new Array(15).fill(50)])).toBe(true);
  expect(isSlow([50, 50])).toBe(false);
  // 30 frames a second, to save energy.
  expect(isSlow(new Array(60).fill(35))).toBe(false);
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

it('takes the blur of cards away first when scrolling is slow, and then the rest', () => {
  vi.useFakeTimers();
  const dataset = {};
  const stored = new Map();
  const next = [];
  let now = 0;
  const window = {
    navigator: { hardwareConcurrency: 8 },
    matchMedia: () => ({ matches: false }),
    CSS: { supports: () => true },
  };
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', window.navigator);
  vi.stubGlobal('document', {
    documentElement: { dataset, removeAttribute: () => Reflect.deleteProperty(dataset, 'glassCards') },
    querySelectorAll: () => [],
  });
  vi.stubGlobal('sessionStorage', { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) });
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
