import { isEfficient, onEfficiencyChange, scrollingIsSlow, skippedShare, slowShare } from './efficiency';

/**
 * Decides how much glass this device gets, as `<html data-glass>` (the looks are in main.scss):
 * - no attribute: flat surfaces, in the efficiency mode (lib/efficiency.js) and for people who asked for more contrast
 * - `light`: clear cards and controls, which cost no more than a flat background. What floats is opaque
 * - `frost`: what floats blurs the page behind it so much that only its colors come through, for people who asked for less
 *   transparency
 * - `blur`: bars, menus and dialogs are clear glass
 * On high-end devices cards blur what is behind them too (`<html data-glass-cards>`), and Chromium bends the page at the
 * edges of the bars, like a lens (`refract`). If scrolling turns out to be slow, cards lose their blur first, then
 * everything goes back to `light`, and if that isn't enough, the efficiency mode is turned on. All last for the rest of
 * the visit.
 */
const STORAGE_KEY = 'glass-level';
const FRAMES = 60;
const SLOW_SHARE = 0.2;
/** Higher, because a skipped frame is shorter than a slow one. */
const SKIPPED_SHARE = 0.3;

let bends = false;
let filters = 0;
/** What is in the storage, for browsers that block it. */
let reducedTo = null;

export default function setupGlass(scroller) {
  applyGlass();
  onEfficiencyChange(applyGlass);
  watchFrames(scroller, reduceGlass);
}

function applyGlass() {
  const root = document.documentElement;
  const level = glassLevel();
  const bent = bends;
  bends = level === 'blur' && canRefract();
  if (level) root.dataset.glass = level;
  else root.removeAttribute('data-glass');
  if (['blur', 'frost'].includes(level) && readStorage() !== 'bars' && isHighEnd()) root.dataset.glassCards = '';
  else root.removeAttribute('data-glass-cards');
  if (bent && !bends) removeLenses();
}

function removeLenses() {
  for (const element of document.querySelectorAll('[data-refracts]')) element.style.removeProperty('--floating-filter');
}

/** @returns {'' | 'light' | 'frost' | 'blur'} */
export function glassLevel({
  navigator = window.navigator,
  matchMedia = window.matchMedia.bind(window),
  CSS = window.CSS,
  storage = readStorage(),
  efficient = isEfficient(),
} = {}) {
  if (efficient || matchMedia('(prefers-contrast: more)').matches) return '';
  const blurs = CSS?.supports?.('backdrop-filter', 'blur(1px)') || CSS?.supports?.('-webkit-backdrop-filter', 'blur(1px)');
  if (!blurs || navigator.connection?.saveData || storage === 'light') return 'light';
  return matchMedia('(prefers-reduced-transparency: reduce)').matches ? 'frost' : 'blur';
}

/** Whether too many of these frame times (ms) were slow or skipped. */
export function isSlow(frames) {
  return frames.length >= FRAMES && (slowShare(frames) >= SLOW_SHARE || skippedShare(frames) >= SKIPPED_SHARE);
}

/** One step less glass. @returns {boolean} Whether there is still some that could be too much */
function reduceGlass() {
  const root = document.documentElement;
  if (!root.dataset.glass || root.dataset.glass === 'light') {
    scrollingIsSlow();
    return false;
  }
  const hadCards = 'glassCards' in root.dataset;
  if (hadCards) root.removeAttribute('data-glass-cards');
  else root.dataset.glass = 'light';
  bends = false;
  removeLenses();
  reducedTo = hadCards ? 'bars' : 'light';
  try {
    sessionStorage.setItem(STORAGE_KEY, reducedTo);
  } catch {
    /* It is measured again on the next page then. */
  }
  return true;
}

function readStorage() {
  if (reducedTo) return reducedTo;
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Measures frames only while the page scrolls, which is when a blur has to be drawn again. */
function watchFrames(scroller, onSlow) {
  let frames = [];
  let last = 0;
  let scrolledAt = 0;
  let running = false;
  // The first seconds are slow on every device.
  setTimeout(() => scroller.addEventListener('scroll', onScroll, { passive: true }), 3000);

  function onScroll() {
    scrolledAt = performance.now();
    // Nothing is left to take away.
    if (running || isEfficient()) return;
    running = true;
    last = 0;
    requestAnimationFrame(measure);
  }

  function measure(now) {
    if (isEfficient()) {
      // The frames are from the time with glass.
      frames = [];
      running = false;
      return;
    }
    if (last) frames.push(now - last);
    last = now;
    if (isSlow(frames)) {
      frames = [];
      if (!onSlow()) {
        scroller.removeEventListener('scroll', onScroll);
        return;
      }
    }
    if (frames.length >= FRAMES * 2) frames = frames.slice(FRAMES);
    running = now - scrolledAt < 120;
    if (running) requestAnimationFrame(measure);
  }
}

/** Safari and Firefox don't tell the memory, and Safari never more than 8 cores. */
export function isHighEnd({ deviceMemory = 8, hardwareConcurrency } = window.navigator) {
  return deviceMemory >= 8 && hardwareConcurrency >= 8;
}

/** Only Chromium draws SVG filters behind an element. Others would ignore the whole `backdrop-filter`. */
function canRefract() {
  return Boolean(navigator.userAgentData?.brands.some(({ brand }) => brand === 'Chromium')) && isHighEnd();
}

/** How far the page is moved at the very edge, in pixels, and how wide the edge is. */
const BEND = 26;
const RIM = 22;
/** Glass bends blue more than red, which gives its edge thin fringes of color. */
const FRINGE = 0.08;

/**
 * Bends what is behind the edge of a floating element, like a lens. Does nothing where that isn't possible.
 * @template {HTMLElement} T
 * @param {T} element
 * @returns {T}
 */
export function refract(element) {
  if (!bends || typeof ResizeObserver !== 'function') return element;
  const id = `glass-${++filters}`;
  let size = '';
  let timer;
  element.dataset.refracts = '';
  new ResizeObserver(() => {
    clearTimeout(timer);
    // At once the first time. While a window is resized, the plain blur is shown until it has its new size.
    if (size) element.style.removeProperty('--floating-filter');
    timer = setTimeout(draw, size ? 150 : 0);
  }).observe(element);
  return element;

  function draw() {
    const { offsetWidth: width, offsetHeight: height } = element;
    size = `${width}x${height}`;
    document.getElementById(`${id}-svg`)?.remove();
    // Hidden, or its page is gone.
    if (!bends || !width || !height) return;
    const radius = Math.min(Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0, height / 2);
    drawFilter(id, width, height, lensMap(width, height, radius));
    element.style.setProperty('--floating-filter', `url(#${id}) saturate(var(--lens-color)) var(--lens-light)`);
  }
}

/** Slightly blurred in the middle, so that text on it can be read. Clear but bent at the edge, each color a bit differently. */
function drawFilter(id, width, height, map) {
  const holder = document.createElement('div');
  holder.innerHTML = `<svg id='${id}-svg' width='0' height='0' style='position:absolute' aria-hidden='true'>
    <filter id='${id}' x='0' y='0' width='${width}' height='${height}' filterUnits='userSpaceOnUse' color-interpolation-filters='sRGB'>
      <feImage href='${map}' x='0' y='0' width='${width}' height='${height}' preserveAspectRatio='none' result='map' />
      <feGaussianBlur in='SourceGraphic' stdDeviation='3' result='middle' />
      <feGaussianBlur in='SourceGraphic' stdDeviation='0.7' result='clear' />
      ${bendColor('red', 1 - FRINGE, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0')}
      ${bendColor('green', 1, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0')}
      ${bendColor('blue', 1 + FRINGE, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0')}
      <feBlend in='red' in2='green' mode='screen' result='warm' />
      <feBlend in='warm' in2='blue' mode='screen' result='bent' />
      <feColorMatrix in='map' values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0' result='rim' />
      <feComposite in='bent' in2='rim' operator='in' result='lens' />
      <feMerge><feMergeNode in='middle' /><feMergeNode in='lens' /></feMerge>
    </filter>
  </svg>`;
  document.body.append(holder.firstElementChild);
}

function bendColor(color, amount, matrix) {
  return `<feDisplacementMap in='clear' in2='map' scale='${BEND * 2 * amount}' xChannelSelector='R' yChannelSelector='G' />
      <feColorMatrix values='${matrix}  0 0 0 1 0' result='${color}' />`;
}

/** Red and green say how far each pixel is moved, and blue how much of the edge is seen instead of the middle. */
function lensMap(width, height, radius) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  const rim = Math.min(RIM, height / 2.5);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [dx, dy] = bend(x + 0.5 - width / 2, y + 0.5 - height / 2, width / 2, height / 2, radius, rim);
      const index = (y * width + x) * 4;
      image.data[index] = 128 + dx * 127;
      image.data[index + 1] = 128 + dy * 127;
      image.data[index + 2] = Math.sqrt(Math.min(1, Math.hypot(dx, dy))) * 255;
      image.data[index + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

/** The direction to the middle at a point of a rounded box around the origin, from 0 (flat) to 1 (its edge). */
export function bend(x, y, halfWidth, halfHeight, radius, rim) {
  const qx = Math.abs(x) - (halfWidth - radius);
  const qy = Math.abs(y) - (halfHeight - radius);
  const corner = qx > 0 && qy > 0;
  const length = Math.hypot(qx, qy) || 1;
  const distance = radius - (corner ? length : Math.max(qx, qy));
  if (distance >= rim) return [0, 0];
  const strength = (1 - Math.max(distance, 0) / rim) ** 2;
  const nx = corner ? qx / length : Number(qx > qy);
  const ny = corner ? qy / length : Number(qx <= qy);
  return [-Math.sign(x) * nx * strength, -Math.sign(y) * ny * strength];
}
