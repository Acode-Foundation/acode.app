import { clampView, lastPoints, panView, zoomView } from './zoom';

/**
 * Zooming and moving a chart: pinch and drag on touch screens, Shift (or Ctrl, which is also a pinch on a trackpad) and
 * scroll with a mouse, + − 0 and the arrow keys when the chart has the focus. A double click shows the first view again.
 * What it shows stays when the numbers are updated.
 */

const HINT_KEY = 'chart-zoom-used';
const zooms = new WeakMap();

/** @returns {ReturnType<typeof createZoom> | undefined} */
export const getZoom = (canvas) => zooms.get(canvas);

/**
 * @param {HTMLCanvasElement} canvas
 * @param {object} options
 * @param {() => import('chart.js').Chart | undefined} options.getChart
 * @param {() => void} options.redraw Draws the chart with `view()`
 * @param {string} options.label
 */
export function setupZoom(canvas, options) {
  if (!zooms.has(canvas)) zooms.set(canvas, createZoom(canvas, options));
  return zooms.get(canvas);
}

function createZoom(canvas, { getChart, redraw, label }) {
  const box = canvas.parentElement;
  const touch = window.matchMedia?.('(pointer: coarse)').matches;
  let size = 0;
  let initial = 0;
  let source;
  /** Null until something was zoomed. `end` counts from the last point, so new points move the view along. */
  let state = null;
  let frame = 0;
  let pinch = null;
  let drag = null;
  let passing = false;

  const range = element('span', 'chart-range');
  const reset = element('button', 'chart-reset');
  reset.type = 'button';
  reset.textContent = 'Reset';
  reset.onclick = () => {
    // A point that was tapped is of the part before.
    canvas.dispatchEvent(new MouseEvent('mouseout'));
    show(null);
    box.focus({ preventScroll: true });
  };
  const bar = element('div', 'chart-zoom');
  bar.append(range, reset);
  bar.hidden = true;
  const hint = element('span', 'chart-hint');
  hint.setAttribute('role', 'tooltip');
  hint.textContent = touch ? 'Pinch to zoom' : 'Shift + scroll to zoom';

  return { view, update };

  function view() {
    if (!state) return lastPoints(size, initial);
    return clampView({ from: size - state.end - state.span, to: size - state.end }, size);
  }

  /** @param {{ size: number, initial?: number, range?: string, source?: string }} zoom With another `source` it starts again */
  function update(zoom) {
    if (!size && zoom.size > 5) attach();
    if (zoom.source !== source) state = null;
    source = zoom.source;
    size = zoom.size;
    initial = zoom.initial || size;
    range.textContent = zoom.range || '';
    bar.hidden = !state;
    box.classList.toggle('is-zoomed', Boolean(state));
  }

  function attach() {
    box.classList.add('chart-container--zoom');
    box.tabIndex = 0;
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `${label}. Use + and − to zoom, the arrow keys to move and 0 to reset.`);
    box.append(bar, hint);
    box.addEventListener('wheel', onWheel, { passive: false });
    box.addEventListener('dblclick', (event) => !bar.contains(event.target) && show(null));
    box.addEventListener('keydown', onKey);
    box.addEventListener('pointerdown', onDown);
    box.addEventListener('pointermove', onMove);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) box.addEventListener(type, onUp);
    // Not passive: the browser would zoom the whole page.
    box.addEventListener('touchstart', onTouch, { passive: false });
    box.addEventListener('touchmove', onTouch, { passive: false });
    box.addEventListener('pointercancel', () => {
      passing = true;
    });
    for (const type of ['touchend', 'touchcancel']) box.addEventListener(type, onTouchEnd);
    hint.hidden = touch || wasUsed();
    // It is always there on touch screens, so one chart of the page is enough.
    if (touch && !wasUsed())
      requestAnimationFrame(() => {
        hint.hidden = Boolean(document.querySelector('.chart-hint:not([hidden])'));
      });
  }

  function show(next) {
    state = next && { span: next.to - next.from, end: size - next.to };
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (canvas.isConnected) redraw();
    });
  }

  function zoom(factor, anchor) {
    const next = zoomView(view(), size, factor, anchor);
    markUsed();
    show(next);
  }

  /** Where the pointer is in the plot, from 0 to 1. */
  function anchorOf(clientX) {
    const { left, right } = plot();
    return Math.min(Math.max((clientX - canvas.getBoundingClientRect().left - left) / (right - left || 1), 0), 1);
  }

  function plot() {
    return getChart()?.chartArea || { left: 0, right: canvas.clientWidth };
  }

  function onWheel(event) {
    if (!event.shiftKey && !event.ctrlKey) {
      // Someone who scrolls over a chart may be trying to zoom.
      hint.classList.add('is-shown');
      clearTimeout(hint.timer);
      hint.timer = setTimeout(() => hint.classList.remove('is-shown'), 1500);
      return;
    }
    event.preventDefault();
    // Browsers turn Shift and scroll into sideways scrolling.
    const lines = event.deltaMode === 1 ? 16 : 1;
    const delta = (event.deltaY || event.deltaX) * lines;
    // A pinch on a trackpad comes in much smaller steps.
    const speed = event.ctrlKey ? 0.01 : 0.002;
    zoom(Math.exp(Math.min(Math.max(delta, -200), 200) * speed), anchorOf(event.clientX));
  }

  function onTouch(event) {
    if (event.touches.length !== 2) {
      pinch = null;
      return;
    }
    if (event.cancelable) event.preventDefault();
    drag = null;
    const [a, b] = event.touches;
    const distance = Math.max(Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), 10);
    const middle = (a.clientX + b.clientX) / 2;
    passing = true;
    if (!pinch) {
      pinch = { distance, view: view(), anchor: anchorOf(middle) };
      return;
    }
    markUsed();
    const zoomed = zoomView(pinch.view, size, pinch.distance / distance, pinch.anchor);
    // The fingers can also move the chart.
    show(panView(zoomed, size, (pinch.anchor - anchorOf(middle)) * (zoomed.to - zoomed.from)));
  }

  /** A finger that scrolled the page over the chart, or a pinch, didn't choose a point. */
  function onTouchEnd({ touches }) {
    pinch = null;
    if (!passing || touches?.length) return;
    passing = false;
    canvas.dispatchEvent(new MouseEvent('mouseout'));
  }

  function onDown(event) {
    if (event.button || pinch || bar.contains(event.target)) return;
    const current = view();
    // Nothing is outside the view.
    if (current.to - current.from >= size) return;
    drag = { x: event.clientX, view: current, moved: false };
  }

  function onMove(event) {
    if (!drag || pinch) return;
    // The button was released outside of the chart.
    if (!event.buttons) {
      onUp(event);
      return;
    }
    const distance = event.clientX - drag.x;
    if (!drag.moved) {
      if (Math.abs(distance) < 6) return;
      drag.moved = true;
      // A finger that moves the chart doesn't choose a point either.
      if (event.pointerType !== 'mouse') passing = true;
      box.setPointerCapture?.(event.pointerId);
      box.classList.add('is-moving');
    }
    const { left, right } = plot();
    show(panView(drag.view, size, (-distance / (right - left || 1)) * (drag.view.to - drag.view.from)));
  }

  function onUp({ type, target }) {
    // Fingers are captured by the canvas at first, which loses them once the box takes over.
    if (type === 'lostpointercapture' && target !== box) return;
    drag = null;
    box.classList.remove('is-moving');
  }

  function onKey(event) {
    if (event.target !== box || event.altKey || event.ctrlKey || event.metaKey) return;
    const current = view();
    const step = Math.max(1, (current.to - current.from) / 10);
    const actions = {
      '+': () => zoom(0.8, 1),
      '=': () => zoom(0.8, 1),
      '-': () => zoom(1.25, 1),
      0: () => show(null),
      ArrowLeft: () => show(panView(current, size, -step)),
      ArrowRight: () => show(panView(current, size, step)),
    };
    if (!actions[event.key]) return;
    event.preventDefault();
    actions[event.key]();
  }

  function markUsed() {
    hint.hidden = true;
    try {
      localStorage.setItem(HINT_KEY, '1');
    } catch {
      /* The hint is shown again next time then. */
    }
  }
}

function wasUsed() {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function element(tagName, className) {
  const node = document.createElement(tagName);
  node.className = className;
  return node;
}
