export const HOME_MIN_SPONSORS = 6;
const ROWS = 2;

/**
 * Which sponsors fit in two rows. Follows the dense placement of the CSS grid: every card goes to the first free place,
 * and those that would start another row are left out. A wide card takes a single column rather than being left out for
 * a lower tier. In a single column the first six are shown.
 * @param {{ columns: number, rows: number }[]} cards The cells that each card takes, highest tier first
 * @param {number} columns
 * @returns {Map<number, number>} The cards that are shown, with the number of columns that each one gets
 */
export function selectSponsorCards(cards, columns) {
  if (columns === 1) return new Map([...cards.keys()].slice(0, HOME_MIN_SPONSORS).map((index) => [index, 1]));
  const taken = Array.from({ length: ROWS }, () => new Array(columns).fill(false));
  const visible = new Map();
  for (const [index, card] of cards.entries()) {
    const width = Math.min(columns, card.columns);
    if (take(taken, width, card.rows)) visible.set(index, width);
    else if (width > 1 && take(taken, 1, card.rows)) visible.set(index, 1);
  }
  return visible;
}

/** Takes the first free place of this size. Returns whether there was one. */
function take(taken, width, height) {
  for (let row = 0; row + height <= taken.length; row++) {
    const rows = taken.slice(row, row + height);
    for (let column = 0; column + width <= rows[0].length; column++) {
      if (rows.some((cells) => cells.slice(column, column + width).includes(true))) continue;
      for (const cells of rows) cells.fill(true, column, column + width);
      return true;
    }
  }
  return false;
}

const spanOf = (value) => Number.parseInt(String(value).replace('span ', ''), 10) || 1;

function columnCount(grid, cards, spans) {
  if (!grid.clientWidth) return 0;
  const style = getComputedStyle(grid);
  const tracks = style.gridTemplateColumns.trim().split(/\s+/);
  if (tracks.every((track) => /^\d+(?:\.\d+)?px$/.test(track))) return tracks.length;

  // Some engines retain repeat()/minmax() in computed styles. Derive a track
  // width from any visible card, including a double-width premium card.
  const index = cards.findIndex((card) => card.getBoundingClientRect().width > 0);
  if (index < 0) return 0;
  const gap = Number.parseFloat(style.columnGap) || 0;
  const trackWidth = (cards[index].getBoundingClientRect().width - (spans[index] - 1) * gap) / spans[index];
  return Math.max(1, Math.round((grid.clientWidth + gap) / (trackWidth + gap)));
}

export function setupSponsorGrid(grid, signal) {
  if (signal.aborted || typeof ResizeObserver !== 'function') return;
  const cards = [...grid.children];
  const update = () => {
    if (signal.aborted || !grid.isConnected) return;
    // The sizes from the styles, not those of the last time.
    for (const card of cards) card.style.gridColumn = '';
    const sizes = cards.map((card) => {
      const { gridColumnStart, gridRowStart } = getComputedStyle(card);
      return { columns: spanOf(gridColumnStart), rows: spanOf(gridRowStart) };
    });
    const columns = columnCount(
      grid,
      cards,
      sizes.map((size) => size.columns),
    );
    if (!columns) return;
    const visible = selectSponsorCards(sizes, columns);
    for (const [index, card] of cards.entries()) {
      card.hidden = !visible.has(index);
      if (visible.get(index) < sizes[index].columns) card.style.gridColumn = `span ${visible.get(index)}`;
    }
  };
  update();
  const observer = new ResizeObserver(update);
  observer.observe(grid);
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });
}
