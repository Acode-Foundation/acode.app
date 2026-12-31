/**
 * Badges with the number of items waiting for an admin, on their tab and on the shortcut that leads to it on phones.
 * @param {object} options
 * @param {() => HTMLElement} options.getRoot The admin page
 * @param {AbortSignal} options.signal
 */
export default function createAttention({ getRoot, signal }) {
  /** Tabs that have counted their items themselves, which is newer than what `load` gets. */
  const counted = new Set();
  /** What every tab has shown last, because tabs without a shortcut of their own share the badge of the menu. */
  const waiting = new Map();
  return { load, count };

  /** Fills the badges of tabs that were not opened yet. The panel works without them. */
  async function load() {
    try {
      const res = await fetch('/api/admin/attention', { signal });
      if (!res.ok) return;
      const numbers = await res.json();
      for (const id of ['updates', 'holds', 'proLinks']) if (!counted.has(id)) show(id, numbers[id]);
    } catch (error) {
      if (!signal.aborted) console.error('Failed to load items waiting for review', error);
    }
  }

  /** To be called by a tab whenever its items are loaded. */
  function count(id, number) {
    counted.add(id);
    show(id, number);
  }

  function show(id, number) {
    const root = getRoot();
    const shortcutOf = (tab) => root.querySelector(`[data-shortcut="${tab}"]`);
    waiting.set(id, number || 0);
    setBadge(root.querySelector(`[data-tab="${id}"]`), number);
    if (shortcutOf(id)) return setBadge(shortcutOf(id), number);
    const inMenu = [...waiting].filter(([tab]) => !shortcutOf(tab));
    setBadge(
      shortcutOf('menu'),
      inMenu.reduce((sum, [, count]) => sum + count, 0),
    );
  }

  function setBadge(button, number) {
    button?.querySelector('.tab-badge')?.remove();
    if (!number) return;
    button?.append(
      <span className='tab-badge' title={`${number} waiting for review`}>
        {number > 99 ? '99+' : number}
      </span>,
    );
  }
}
