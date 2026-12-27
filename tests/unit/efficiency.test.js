// @vitest-environment jsdom
const root = document.documentElement;
let battery;
let device;
let now;
let frames;
let idle;
let listeners;

/** A new page of the same visit, unless the storage is cleared. */
async function open() {
  vi.resetModules();
  root.removeAttribute('data-efficiency');
  root.removeAttribute('data-motion');
  // The page before is gone.
  listeners.abort();
  listeners = new AbortController();
  const module = await import('../../client/lib/efficiency');
  module.default();
  await vi.waitFor(() => expect(battery?.onlevelchange || !battery).toBeTruthy());
  await Promise.resolve();
  return module;
}

const mode = () => ({ ...root.dataset });

/** Draws this many frames that each take so long. */
function draw(count, time) {
  for (let i = 0; i < count && frames.length; i++) {
    now += time;
    frames.shift()(now);
  }
}

/** Animations after each other, as people use the site. */
function animate(module, count, time) {
  for (let i = 0; i < count; i++) {
    module.measureAnimation(300);
    draw(40, time);
  }
}

/** Lets the page be idle until the CPU is tested. @returns {number} In how many parts */
function testCpu() {
  let parts = 0;
  vi.advanceTimersByTime(1500);
  while (idle) {
    const run = idle;
    idle = null;
    run();
    parts++;
    vi.advanceTimersByTime(100);
  }
  return parts;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.body.className = '';
  now = 0;
  listeners = new AbortController();
  const add = EventTarget.prototype.addEventListener;
  vi.spyOn(document, 'addEventListener').mockImplementation((event, listener) => add.call(document, event, listener, { signal: listeners.signal }));
  frames = [];
  device = { deviceMemory: 8, hardwareConcurrency: 8 };
  battery = Object.assign(new EventTarget(), { level: 1, charging: false });
  const listen = battery.addEventListener.bind(battery);
  battery.addEventListener = (event, listener) => {
    battery[`on${event}`] = true;
    listen(event, listener);
  };
  vi.stubGlobal('navigator', {
    get deviceMemory() {
      return device.deviceMemory;
    },
    get hardwareConcurrency() {
      return device.hardwareConcurrency;
    },
    storage: { estimate: async () => ({ quota: device.quota ?? 10 * 1024 ** 3 }) },
    getBattery: async () => battery,
  });
  idle = null;
  vi.stubGlobal('requestAnimationFrame', (callback) => frames.push(callback));
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  window.matchMedia = () => ({ matches: false });
  window.requestIdleCallback = (callback) => {
    idle = callback;
  };
});

afterEach(() => {
  listeners.abort();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('stays off on a device that is fast enough, and where nothing is known', async () => {
  const { reducedMotion, scrollBehavior } = await open();
  expect(mode()).toEqual({});
  expect(reducedMotion()).toBe(false);
  expect(scrollBehavior()).toBe('smooth');
  device = {};
  await open();
  expect(mode()).toEqual({});
});

it.each([
  ['little memory', { deviceMemory: 2, hardwareConcurrency: 8 }],
  ['few cores', { deviceMemory: 8, hardwareConcurrency: 2 }],
  ['a small disk and not much memory', { deviceMemory: 4, hardwareConcurrency: 8, quota: 5 * 1024 ** 3 }],
])('is on with %s', async (_name, values) => {
  device = values;
  const { isEfficient, isMotionOff, scrollBehavior } = await open();
  await vi.waitFor(() => expect(mode()).toEqual({ efficiency: '', motion: 'off' }));
  expect(isEfficient()).toBe(true);
  expect(isMotionOff()).toBe(true);
  expect(scrollBehavior()).toBe('auto');
});

it('does not count a small disk alone, which private windows seem to have', async () => {
  device = { deviceMemory: 8, hardwareConcurrency: 8, quota: 1024 ** 3 };
  await open();
  await new Promise((resolve) => setTimeout(resolve));
  expect(mode()).toEqual({});
});

it('is on below 20% of battery, until it is charged', async () => {
  const { onEfficiencyChange } = await open();
  const changed = vi.fn();
  onEfficiencyChange(changed);
  const set = (level, charging, event) => {
    Object.assign(battery, { level, charging });
    battery.dispatchEvent(new Event(event));
    return 'efficiency' in root.dataset;
  };
  expect(set(0.2, false, 'levelchange')).toBe(false);
  expect(set(0.19, false, 'levelchange')).toBe(true);
  expect(set(0.18, false, 'levelchange')).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(set(0.18, true, 'chargingchange')).toBe(false);
  expect(mode()).toEqual({});
  expect(changed).toHaveBeenCalledTimes(2);
});

it('stays on when a slow device is charged', async () => {
  device = { deviceMemory: 2, hardwareConcurrency: 8 };
  await open();
  battery.charging = true;
  battery.dispatchEvent(new Event('chargingchange'));
  expect('efficiency' in root.dataset).toBe(true);
});

it('works without a battery to ask', async () => {
  navigator.getBattery = async () => {
    throw new Error('Not allowed');
  };
  battery = null;
  await open();
  expect(mode()).toEqual({});
});

it('measures the CPU while the page is idle, remembers a slow one and measures it again next time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  let cost = 20;
  // Each time it is asked the work has taken so long.
  performance.now.mockImplementation(() => {
    now += cost;
    return now;
  });
  await open();
  expect(mode()).toEqual({});
  testCpu();
  expect('efficiency' in root.dataset).toBe(true);

  cost = 1;
  await open();
  expect('efficiency' in root.dataset).toBe(true);
  testCpu();
  expect('efficiency' in root.dataset).toBe(false);
  expect(localStorage).toHaveLength(0);
});

it.each([
  ['the first run is fast', [2], 1, false],
  ['a later run is fast', [40, 2], 2, false],
  ['all runs are slow', [40, 20, 15, 14, 14], 5, true],
])('tests the CPU in parts, so that nothing waits for it: %s', async (_name, runs, parts, slow) => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  // Asked at the start and at the end of a run.
  let asked = 0;
  performance.now.mockImplementation(() => {
    if (asked++ % 2) now += runs.shift();
    return now;
  });
  await open();
  expect(testCpu()).toBe(parts);
  expect(runs).toEqual([]);
  expect('efficiency' in root.dataset).toBe(slow);
});

it('does not test the CPU of a device that is known to be slow', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  device = { deviceMemory: 2, hardwareConcurrency: 8 };
  await open();
  const before = performance.now.mock.calls.length;
  testCpu();
  expect(performance.now.mock.calls.length).toBe(before);
  expect(localStorage).toHaveLength(0);
});

it('turns only the animations off when they are choppy, for the rest of the visit', async () => {
  let module = await open();
  animate(module, 2, 60);
  expect(mode()).toEqual({});
  animate(module, 3, 60);
  expect(mode()).toEqual({ motion: 'off' });
  expect(module.isEfficient()).toBe(false);
  expect(module.reducedMotion()).toBe(true);
  frames = [];
  module.measureAnimation();
  expect(frames).toHaveLength(0);
  module = await open();
  expect(module.isMotionOff()).toBe(true);
});

it('leaves animations on at 60 and at 30 frames a second, and with single slow frames', async () => {
  const module = await open();
  animate(module, 6, 16);
  animate(module, 10, 33.4);
  expect(mode()).toEqual({});
  expect(module.isChoppy([...new Array(60).fill(16), 300, 60, 60])).toBe(false);
  expect(module.isChoppy([...new Array(50).fill(16), ...new Array(20).fill(60)])).toBe(true);
  expect(module.isChoppy(new Array(30).fill(40))).toBe(true);
  expect(module.isChoppy([60, 60, 60])).toBe(false);
  // A busy script, such as when a tab with charts opens.
  expect(module.isChoppy([300, 300, ...new Array(24).fill(16.7)])).toBe(false);
});

it.each([60, 90, 120, 240])('notices the same stutter on a screen with %i Hz', async (rate) => {
  const { isChoppy } = await open();
  const fast = 1000 / rate;
  expect(isChoppy([...new Array(9).fill(60), ...new Array(Math.ceil(500 / fast)).fill(fast)])).toBe(true);
  expect(isChoppy([...new Array(3).fill(60), ...new Array(Math.ceil(900 / fast)).fill(fast)])).toBe(false);
});

it('does not blame the device for a CPU that is slow because of a low battery', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  let cost = 20;
  performance.now.mockImplementation(() => {
    now += cost;
    return now;
  });
  battery.level = 0.1;
  await open();
  testCpu();
  expect(localStorage).toHaveLength(0);
  cost = 1;
  idle = null;
  battery.charging = true;
  battery.dispatchEvent(new Event('chargingchange'));
  expect(mode()).toEqual({});
  testCpu();
  expect(mode()).toEqual({});
});

it('measures the CPU of a page that was opened in the background once it is looked at', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  performance.now.mockImplementation(() => {
    now += 20;
    return now;
  });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await open();
  testCpu();
  expect(mode()).toEqual({});
  hidden.mockReturnValue(false);
  idle = null;
  document.dispatchEvent(new Event('visibilitychange'));
  testCpu();
  expect('efficiency' in root.dataset).toBe(true);
});

it('starts to measure with transitions, but not while a page loads', async () => {
  await open();
  document.body.classList.add('loading');
  document.dispatchEvent(new Event('transitionstart'));
  expect(frames).toHaveLength(0);
  document.body.classList.remove('loading');
  document.dispatchEvent(new Event('transitionstart'));
  document.dispatchEvent(new Event('animationstart'));
  expect(frames).toHaveLength(1);
  draw(60, 16);
  expect(frames).toHaveLength(0);
});
