const TRIGGER = 64;
const LIMIT = 96;

/**
 * Refreshes the open tab when the page is pulled down from its top.
 * @param {object} options
 * @param {HTMLElement} options.scroller
 * @param {HTMLElement} options.root Pulls that start outside of it, or in a menu or field, do nothing
 * @param {() => (HTMLButtonElement & { refresh: () => Promise<void> }) | undefined} options.getButton
 *   The refresh button of the open tab, which stays the way to refresh without touch
 * @param {AbortSignal} options.signal
 */
export default function pullToRefresh({ scroller, root, getButton, signal }) {
  const indicator = (
    <div className='pull-indicator' aria-hidden='true'>
      <span className='icon refresh' />
    </div>
  );
  root.append(indicator);
  let start = null;
  let distance = 0;
  let busy = false;

  scroller.addEventListener('touchstart', onStart, { passive: true, signal });
  // Not passive: the browser would scroll or reload the page as well.
  scroller.addEventListener('touchmove', onMove, { passive: false, signal });
  scroller.addEventListener('touchend', onEnd, { signal });
  scroller.addEventListener('touchcancel', reset, { signal });

  function onStart({ touches, target }) {
    start = null;
    if (busy || touches.length !== 1 || scroller.scrollTop > 0 || !root.contains(target) || !getButton()) return;
    if (target.closest('.tabs-nav, .mobile-nav, .mobile-nav-backdrop, input, select, textarea')) return;
    for (let node = target; node !== root; node = node.parentElement) if (node.scrollTop > 0) return;
    start = { x: touches[0].clientX, y: touches[0].clientY, pulling: false };
  }

  function onMove(event) {
    if (!start) return;
    if (event.touches.length !== 1) {
      reset();
      return;
    }
    const down = event.touches[0].clientY - start.y;
    if (!start.pulling) {
      const sideways = Math.abs(event.touches[0].clientX - start.x);
      if (!down && !sideways) return;
      if (down <= sideways) {
        start = null;
        return;
      }
      start.pulling = true;
      indicator.classList.add('is-pulling');
    }
    if (event.cancelable) event.preventDefault();
    distance = Math.max(0, Math.min(down / 2, LIMIT));
    show(distance);
  }

  async function onEnd() {
    if (!start?.pulling || distance < TRIGGER) {
      reset();
      return;
    }
    start = null;
    busy = true;
    indicator.classList.remove('is-pulling');
    indicator.classList.add('is-loading');
    show(TRIGGER);
    // Nothing is loaded right after another refresh, so show at least that the pull worked.
    await Promise.all([getButton()?.refresh(), new Promise((resolve) => setTimeout(resolve, 500))]);
    busy = false;
    reset();
  }

  function show(offset) {
    indicator.style.setProperty('--pull', `${offset}px`);
    indicator.classList.toggle('is-ready', offset >= TRIGGER);
  }

  function reset() {
    start = null;
    distance = 0;
    indicator.classList.remove('is-pulling', 'is-loading');
    show(0);
  }
}
