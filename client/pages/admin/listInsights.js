/**
 * Loads the statistics above and below a list, along with the list itself.
 * @param {object} options
 * @param {string} options.section See `INSIGHTS` in server/apis/admin.js
 * @param {{ update: Function, showError: Function }[]} options.boards Where `render` puts them. The first one shows an error
 *   if they never loaded; after that, the last numbers stay
 * @param {(data: object) => void} options.render
 * @param {AbortSignal} options.signal
 * @returns {() => Promise<boolean>} Loads them again. The list works without them.
 */
export default function listInsights({ section, boards, render, signal }) {
  let loaded = false;
  return async () => {
    try {
      const res = await fetch(`/api/admin/insights/${section}`, { signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (signal.aborted) return false;
      render(data);
      loaded = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error(`Failed to load ${section} statistics`, error);
      if (!loaded) {
        const [first, ...others] = boards;
        first.showError('Failed to load the statistics. Refresh to try again.');
        for (const board of others) board.update([]);
      }
      return false;
    }
  };
}

/** Shows a list after a card above it changed its filter. */
export function showList(list) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  list.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
}
