/**
 * Works out where the items of a masonry layout go, without touching the page (see masonry.js).
 *
 * - `tile`: number cards. They share full rows of equal heights: 7 cards in a space for 6 become 4 and 3.
 * - `wide`: large charts, next to each other. One that is left over takes all columns but the last of the panels after it.
 * - `panel`: lists and small charts. They are packed into columns that end at the same height.
 */
const DEFAULTS = { gap: 16, tileMin: 160, tileMax: 6, wideMin: 420, wideMax: 2, panelMin: 300, panelMax: 4, justify: true };
/** Panels whose columns are tried in every combination. Those before them go to the shortest column. */
const SEARCHED = 8;
/** How much better (in px² of stretching) another arrangement has to be before items change columns. */
const KEEP = 160 ** 2;

/**
 * @param {('tile' | 'wide' | 'panel')[]} types
 * @param {number} width
 * @param {object} [settings] See `DEFAULTS`
 * @returns {{ sections: object[], widths: number[] }} The widths are needed to measure the heights for `place`
 */
export function plan(types, width, settings) {
  const options = { ...DEFAULTS, ...settings };
  const { gap } = options;
  const columnsFor = (min, most, least = 1) => Math.max(least, Math.min(most, Math.floor((width + gap) / (min + gap))));
  const span = (columns, count = 1) => ((width + gap) / columns) * count - gap;
  const widths = [];
  const sections = [];
  const addRows = (indexes, columns) => {
    for (const row of shareRows(indexes, columns)) {
      sections.push({ kind: 'row', indexes: row });
      for (const index of row) widths[index] = span(row.length);
    }
  };

  for (let start = 0; start < types.length; ) {
    let end = start;
    while (types[end] === types[start]) end++;
    const indexes = range(start, end);
    if (types[start] === 'tile') {
      // Two fit on every phone.
      addRows(indexes, columnsFor(options.tileMin, options.tileMax, 2));
    } else if (types[start] === 'wide') {
      let next = end;
      while (types[next] === 'panel') next++;
      const columns = Math.min(columnsFor(options.panelMin, options.panelMax), next - end + 2);
      const perRow = columnsFor(options.wideMin, options.wideMax);
      const lead = options.justify && columns > 2 && next > end && indexes.length % perRow === (perRow > 1 ? 1 : 0) ? indexes.pop() : undefined;
      if (indexes.length) addRows(indexes, perRow);
      if (lead !== undefined) {
        const panels = range(end, next);
        sections.push({ kind: 'columns', indexes: panels, columns, lead });
        widths[lead] = span(columns, columns - 1);
        for (const index of panels) widths[index] = span(columns);
        end = next;
      }
    } else {
      const columns = Math.min(columnsFor(options.panelMin, options.panelMax), indexes.length);
      sections.push({ kind: 'columns', indexes, columns });
      for (const index of indexes) widths[index] = span(columns);
    }
    start = end;
  }
  return { sections, widths, options, width };
}

/**
 * @param {ReturnType<typeof plan>} layout
 * @param {{ height: number, grows?: boolean }[]} items Natural heights. Items that grow, like charts, take the space left in a column
 * @param {Map<string, number[]>} [memory] The columns used before, so that a small change doesn't move items around
 * @returns {{ boxes: { left: number, top: number, width: number, height: number }[], height: number }}
 */
export function place({ sections, widths, options, width }, items, memory = new Map()) {
  const { gap, justify } = options;
  const boxes = [];
  let top = 0;
  for (const [number, section] of sections.entries()) {
    const { indexes } = section;
    if (section.kind === 'row') {
      const height = Math.max(...indexes.map((index) => items[index].height));
      for (const [column, index] of indexes.entries()) {
        boxes[index] = { left: column * (widths[index] + gap), top, width: widths[index], height };
      }
      top += height + gap;
      continue;
    }

    const { columns, lead } = section;
    const heights = indexes.map((index) => items[index].height + gap);
    const leadHeight = lead === undefined ? 0 : items[lead].height + gap;
    // The large chart lies over all columns but the last.
    const offsets = Array.from({ length: columns }, (_, column) => (lead !== undefined && column < columns - 1 ? leadHeight : 0));
    const key = `${number}:${indexes.length}:${columns}:${lead !== undefined}`;
    const chosen = justify ? balance(heights, offsets, lead !== undefined, memory.get(key)) : stack(heights, offsets);
    const columnOf = justify ? chosen : memory.get(key) || chosen;
    memory.set(key, columnOf);

    const members = Array.from({ length: columns }, (_, column) => indexes.filter((_, position) => columnOf[position] === column));
    const ends = members.map((column, number) => column.reduce((sum, index) => sum + items[index].height + gap, offsets[number]));
    const bottom = Math.max(...ends);
    // Nothing below the large chart: it takes the height of the last column.
    const alone = lead !== undefined && members.slice(0, -1).every((column) => !column.length);
    if (lead !== undefined) {
      boxes[lead] = { left: 0, top, width: widths[lead], height: (alone ? bottom : leadHeight) - gap };
    }
    for (const [column, list] of members.entries()) {
      const growing = list.filter((index) => items[index].grows);
      const stretched = growing.length ? growing : list;
      const extra = justify && list.length ? (bottom - ends[column]) / stretched.length : 0;
      let y = top + offsets[column];
      for (const index of list) {
        const height = items[index].height + (stretched.includes(index) ? extra : 0);
        boxes[index] = { left: column * (widths[index] + gap), top: y, width: widths[index], height };
        y += height + gap;
      }
    }
    top += bottom;
  }
  return { boxes, height: Math.max(0, top - gap), width };
}

function range(start, end) {
  return Array.from({ length: end - start }, (_, index) => start + index);
}

/** Rows whose lengths differ by one at most, the longer ones first. */
function shareRows(indexes, columns) {
  const count = Math.ceil(indexes.length / columns);
  const base = Math.floor(indexes.length / count);
  const longer = indexes.length % count;
  let start = 0;
  return range(0, count).map((row) => {
    const length = base + (row < longer ? 1 : 0);
    start += length;
    return indexes.slice(start - length, start);
  });
}

/** Every item goes to the shortest column. */
function stack(heights, offsets) {
  const ends = [...offsets];
  return heights.map((height) => {
    const column = ends.indexOf(Math.min(...ends));
    ends[column] += height;
    return column;
  });
}

/** The columns with the least stretching. */
function balance(heights, offsets, hasLead, before) {
  const columns = offsets.length;
  const fixed = Math.max(0, heights.length - SEARCHED);
  const ends = [...offsets];
  const counts = offsets.map(() => 0);
  const current = stack(heights.slice(0, fixed), offsets);
  for (const [position, column] of current.entries()) {
    ends[column] += heights[position];
    counts[column]++;
  }
  let best = null;
  let least = Infinity;
  const search = (position) => {
    if (position === heights.length) {
      const value = cost(ends, counts, hasLead);
      if (value < least - 0.5) {
        least = value;
        best = [...current];
      }
      return;
    }
    let triedEmpty = false;
    for (let column = 0; column < columns; column++) {
      // Empty columns of the same height are alike, so the first one is enough and keeps the order.
      const alike = !counts[column] && !(hasLead && column === columns - 1);
      if (alike && triedEmpty) continue;
      if (alike) triedEmpty = true;
      current[position] = column;
      ends[column] += heights[position];
      counts[column]++;
      search(position + 1);
      ends[column] -= heights[position];
      counts[column]--;
    }
    current.length = position;
  };
  search(fixed);

  if (before && before !== best) {
    const oldEnds = [...offsets];
    const oldCounts = offsets.map(() => 0);
    for (const [position, column] of before.entries()) {
      oldEnds[column] += heights[position];
      oldCounts[column]++;
    }
    if (cost(oldEnds, oldCounts, hasLead) <= least + KEEP) return before;
  }
  return best || stack(heights, offsets);
}

/** How far the columns are apart. A column without items would leave a hole. */
function cost(ends, counts, hasLead) {
  const bottom = Math.max(...ends);
  const belowLead = hasLead ? counts.slice(0, -1) : counts;
  const empty = belowLead.filter((count) => !count).length;
  if (hasLead && !counts.at(-1)) return Infinity;
  if (hasLead && empty === belowLead.length) return (bottom - ends[0]) ** 2;
  if (empty) return Infinity;
  return ends.reduce((sum, end) => sum + (bottom - end) ** 2, 0);
}
