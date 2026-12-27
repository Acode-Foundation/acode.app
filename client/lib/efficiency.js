/**
 * The efficiency mode of the site, for slow devices and low batteries: flat surfaces, no glass, no animations and less to
 * load. It is `<html data-efficiency>`, with its looks in main.scss.
 * - RAM, cores and what is left of the disk are known at the start (browsers other than Chromium only tell the cores)
 * - the speed of the CPU is measured once per visit, while the page is idle
 * - the battery is followed: below 20% and not charging turns it on, charging turns it off again
 * - scrolling that is slow even without a blur turns it on for the rest of the visit (lib/glass.js)
 *
 * `<html data-motion="off">` only turns animations off. It comes with the efficiency mode, and also alone when animations
 * turn out to be choppy on a device that seemed fast enough.
 */
const EVENT = 'efficiencychange';
/** Kept for the next visit, which then starts in the right mode. The CPU is measured again each time. */
const CPU_KEY = 'slow-cpu';
/** What was found out while the page was used. Only for this visit. */
const SLOW_KEY = 'slow-frames';
const CHOPPY_KEY = 'choppy-animations';

const LOW_BATTERY = 0.2;
/** In bytes. Newer versions of Chromium say about 10 GB for every larger disk. */
const SMALL_STORAGE = 8 * 1024 ** 3;
/** How long the CPU test may take, in ms. A recent laptop needs about 1, and phones that struggle with this site over 10. */
const SLOW_CPU = 9;
const CPU_RUNS = 5;

/** Longer than a frame at 30 a second, which browsers draw to save energy and which isn't slow. */
const SLOW_FRAME = 45;
const MIN_FPS = 28;
/** At least so long is a frame that was skipped: more than on a screen that only slows down a little to save energy. */
const SKIPPED_FRAME = 26;
/** How much of the time slow frames may take, and how many there are at least. One or two are from a busy script. */
const SLOW_TIME = 0.4;
const SLOW_FRAMES = 6;
/** In ms: three or four animations, so that one that was interrupted doesn't decide. In time, as slow ones have few frames. */
const ENOUGH = 1000;
/** Longer gaps are not from drawing: the tab was in the background, or the page was busy with something else. */
const PAUSE = 400;

/** Why the mode is on. */
const reasons = new Set();
let choppy = false;
let frames = [];
let measureUntil = 0;
let measuring = false;
/** The runs of the CPU test so far, and the time of the fastest. */
let cpuRuns = 0;
let cpuTime = Number.POSITIVE_INFINITY;
/** The test is due, but the battery is low. */
let cpuSkipped = false;

export default function setupEfficiency() {
  if (isLowEnd(navigator)) reasons.add('device');
  if (read('localStorage', CPU_KEY)) reasons.add('cpu');
  if (read('sessionStorage', SLOW_KEY)) reasons.add('frames');
  choppy = Boolean(read('sessionStorage', CHOPPY_KEY));
  apply();
  followBattery();
  checkStorage();
  whenIdle(checkCpu);
  for (const event of ['animationstart', 'transitionstart']) document.addEventListener(event, () => measureAnimation(), { passive: true });
}

/** Whether the simple version of the site is shown. */
export function isEfficient() {
  return reasons.size > 0;
}

/** Whether nothing may move, not even what moves on purpose with reduced motion, such as the menu sheet. */
export function isMotionOff() {
  return isEfficient() || choppy;
}

/** Whether to leave animations out: they are off here, or the person asked for less motion. */
export function reducedMotion() {
  return isMotionOff() || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** For `scrollTo` and `scrollIntoView`. @returns {'auto' | 'smooth'} */
export function scrollBehavior() {
  return reducedMotion() ? 'auto' : 'smooth';
}

/** @param {() => void} listener Called when the mode or the animations are turned on or off */
export function onEfficiencyChange(listener, options) {
  window.addEventListener(EVENT, listener, options);
}

/** Scrolling is slow even with the cheapest glass. */
export function scrollingIsSlow() {
  store('sessionStorage', SLOW_KEY, true);
  setReason('frames', true);
}

/** Few cores or little memory. Unknown values, such as the memory in Safari and Firefox, count as enough. */
export function isLowEnd({ deviceMemory, hardwareConcurrency }) {
  return deviceMemory < 4 || hardwareConcurrency < 4;
}

/**
 * Whether these frame times (ms) of animations are choppy: most of them are slow, or the slow ones take a large part of the
 * time. Their number says little, because a screen with 120 Hz has twice as many fast frames between them.
 */
export function isChoppy(times) {
  const total = sum(times);
  if (total < ENOUGH || times.length < SLOW_FRAMES) return false;
  const median = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
  const slow = times.filter((time) => time > SLOW_FRAME);
  return median > 1000 / MIN_FPS || (slow.length >= SLOW_FRAMES && sum(slow) / total >= SLOW_TIME);
}

function sum(times) {
  return times.reduce((total, time) => total + time, 0);
}

/** The share of frames that took too long to look smooth. */
export function slowShare(times) {
  return times.filter((time) => time > SLOW_FRAME).length / times.length;
}

/**
 * The share of frames that were skipped while others were drawn in time, which looks jerky even at 40 a second. If all take
 * the same time, the screen is just set to fewer frames.
 */
export function skippedShare(times) {
  const usual = [...times].sort((a, b) => a - b)[Math.floor(times.length / 10)];
  return times.filter((time) => time > SKIPPED_FRAME && time > usual * 1.5).length / times.length;
}

/**
 * Counts the frames while something moves. Transitions and animations of CSS call it by themselves; what is moved by a
 * script has to do it. If they are choppy, animations are off for the rest of the visit.
 * @param {number} [duration] How long it moves, in ms
 */
export function measureAnimation(duration = 300) {
  // Loading a page keeps any device busy.
  if (isMotionOff() || document.body.classList.contains('loading')) return;
  measureUntil = Math.max(measureUntil, performance.now() + duration);
  if (measuring) return;
  measuring = true;
  let last = 0;
  requestAnimationFrame(function measure(now) {
    if (last && now - last < PAUSE) frames.push(now - last);
    last = now;
    if (isChoppy(frames)) {
      choppy = true;
      store('sessionStorage', CHOPPY_KEY, true);
      apply();
    }
    // Only the latest count.
    if (sum(frames) >= ENOUGH * 2) frames = frames.slice(frames.length / 2);
    measuring = !isMotionOff() && now < measureUntil && !document.body.classList.contains('loading');
    if (measuring) requestAnimationFrame(measure);
  });
}

function setReason(reason, active) {
  if (reasons.has(reason) === active) return;
  if (active) reasons.add(reason);
  else reasons.delete(reason);
  apply();
}

function apply() {
  const root = document.documentElement;
  const before = `${root.dataset.efficiency} ${root.dataset.motion}`;
  if (isEfficient()) root.dataset.efficiency = '';
  else root.removeAttribute('data-efficiency');
  if (isMotionOff()) root.dataset.motion = 'off';
  else root.removeAttribute('data-motion');
  if (before !== `${root.dataset.efficiency} ${root.dataset.motion}`) window.dispatchEvent(new Event(EVENT));
}

/** Only Chromium tells the battery. */
async function followBattery() {
  try {
    const battery = await navigator.getBattery?.();
    if (!battery) return;
    const update = () => {
      setReason('battery', !battery.charging && battery.level < LOW_BATTERY);
      // It had to wait.
      if (cpuSkipped && !reasons.has('battery')) whenIdle(checkCpu);
    };
    battery.addEventListener('levelchange', update);
    battery.addEventListener('chargingchange', update);
    update();
  } catch {
    /* Not allowed here. */
  }
}

/** Says little alone, and private windows have less too, so it only counts together with little memory. */
async function checkStorage() {
  if (!(navigator.deviceMemory <= 4)) return;
  try {
    const { quota } = await navigator.storage.estimate();
    if (quota < SMALL_STORAGE) setReason('device', true);
  } catch {
    /* It is not needed. */
  }
}

/** The fastest of a few runs counts, because the first ones are slow everywhere. A fast device needs only one or two. */
function checkCpu() {
  // It is known to be slow already.
  if (cpuRuns >= CPU_RUNS || cpuTime < SLOW_CPU || reasons.has('device')) return;
  // To save energy, devices slow the CPU down then, and that would be blamed on the device.
  cpuSkipped = reasons.has('battery');
  if (cpuSkipped) return;
  // Pages in the background get little of it.
  if (document.hidden) {
    document.addEventListener('visibilitychange', () => whenIdle(checkCpu), { once: true });
    return;
  }
  cpuRuns++;
  cpuTime = Math.min(cpuTime, timeWork());
  const slow = cpuTime >= SLOW_CPU;
  if (slow && cpuRuns < CPU_RUNS) {
    // One at a time: together they would hold up a tap on just the devices that are slow.
    whenIdle(checkCpu, 100);
    return;
  }
  store('localStorage', CPU_KEY, slow);
  setReason('cpu', slow);
}

/** What pages do most: make objects, sort them and turn them into texts. @returns {number} How long it took, in ms */
export function timeWork() {
  const start = performance.now();
  let seed = 1;
  const items = Array.from({ length: 2500 }, (_, index) => {
    seed = (seed * 16807) % 2147483647;
    return { id: seed, name: `item ${seed % 997}`, index };
  });
  // Not `localeCompare`, whose speed depends more on the browser than on the device.
  items.sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)) || a.id - b.id);
  JSON.parse(JSON.stringify(items));
  return performance.now() - start;
}

function whenIdle(callback, delay = 1500) {
  if (window.requestIdleCallback) setTimeout(() => window.requestIdleCallback(callback, { timeout: 5000 }), delay);
  else setTimeout(callback, delay * 2);
}

function read(storage, key) {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
}

function store(storage, key, value) {
  try {
    if (value) window[storage].setItem(key, '1');
    else window[storage].removeItem(key);
  } catch {
    /* It is found out again on the next page then. */
  }
}
