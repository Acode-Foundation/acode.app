import { place, plan } from './packing';

/**
 * Packs the children of a container so that they fill its width without holes (see packing.js). `.card` children are
 * tiles, `.board-wide` ones are large and all others are panels. They are placed again when the container or their
 * content changes. Without ResizeObserver they stay in the grid from the styles.
 * @param {HTMLElement} container
 * @param {AbortSignal} signal
 * @param {object} [settings] See `DEFAULTS` in packing.js
 */
export default function masonry(container, signal, settings) {
  if (typeof ResizeObserver !== 'function') return;
  const memory = new Map();
  let frame = 0;

  const later = () => {
    if (!frame) frame = requestAnimationFrame(layout);
  };
  // Heights that the items got here come back once and change nothing.
  const sizes = new ResizeObserver(later);
  const content = new MutationObserver((changes) => {
    for (const { target, addedNodes, removedNodes } of changes) {
      if (target !== container) continue;
      for (const node of removedNodes) if (node.nodeType === 1 && node.parentElement !== container) sizes.unobserve(node);
      for (const node of addedNodes) if (node.nodeType === 1 && node.parentElement === container) sizes.observe(node);
    }
    // Before the next paint, so that new items never show up in the wrong place.
    layout();
  });
  sizes.observe(container);
  for (const item of container.children) sizes.observe(item);
  content.observe(container, { childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'open'], subtree: true });
  document.fonts?.ready.then(() => !signal.aborted && later());
  signal.addEventListener(
    'abort',
    () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      content.disconnect();
    },
    { once: true },
  );

  function layout() {
    cancelAnimationFrame(frame);
    frame = 0;
    const width = container.clientWidth;
    // Another tab is open.
    if (!width) return;
    const items = [...container.children].filter((item) => !item.hidden);
    const gap = Number.parseFloat(getComputedStyle(container).columnGap) || 0;
    const planned = plan(items.map(typeOf), width, { gap, ...settings });
    // Only now, so that the items stay in the grid if anything above fails.
    container.classList.add('masonry');
    // All sizes are written before any is read, so that the browser measures once.
    for (const [index, item] of items.entries()) {
      item.style.width = `${planned.widths[index]}px`;
      item.style.height = '';
    }
    const measured = items.map((item) => ({ height: item.offsetHeight, grows: Boolean(item.querySelector('.chart-container')) }));
    const { boxes, height } = place(planned, measured, memory);
    for (const [index, item] of items.entries()) {
      const box = boxes[index];
      item.style.left = `${box.left}px`;
      item.style.top = `${box.top}px`;
      if (planned.options.justify) item.style.height = `${box.height}px`;
    }
    container.style.height = `${height}px`;
  }
}

function typeOf(item) {
  if (item.classList.contains('card')) return 'tile';
  return item.classList.contains('board-wide') ? 'wide' : 'panel';
}
