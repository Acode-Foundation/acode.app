import { place, plan } from '../../client/components/ui/packing';

const repeat = (type, count) => Array(count).fill(type);
const arrange = (types, width, heights, settings, memory) => {
  const layout = plan(types, width, settings);
  const items = types.map((type, index) => ({ height: heights?.[index] ?? 100 + ((index * 37) % 90), grows: type === 'wide' }));
  return place(layout, items, memory);
};

/** The share of the layout that is neither covered nor a gap, by comparing areas of items grown by the gap. */
function holes({ boxes, height, width }, gap = 16) {
  const covered = boxes.reduce((sum, box) => sum + (box.width + gap) * (box.height + gap), 0);
  return 1 - covered / ((width + gap) * (height + gap));
}

function overlaps(boxes) {
  return boxes.some((a, i) =>
    boxes.some(
      (b, j) =>
        j > i &&
        a.left < b.left + b.width - 0.01 &&
        b.left < a.left + a.width - 0.01 &&
        a.top < b.top + b.height - 0.01 &&
        b.top < a.top + a.height - 0.01,
    ),
  );
}

it.each([282, 336, 520, 740, 900, 1070, 1400])('fills a width of %dpx without holes or overlaps', (width) => {
  const layouts = [
    ['tile', 'wide', 'panel', 'panel'],
    ['wide', ...repeat('panel', 1)],
    ['wide', ...repeat('panel', 5)],
    ['wide', 'wide', 'wide', ...repeat('panel', 3)],
    [...repeat('tile', 6), 'wide', 'wide', ...repeat('tile', 12), 'wide', 'wide', ...repeat('panel', 10)],
    ...Array.from({ length: 13 }, (_, index) => repeat('tile', index + 1)),
    ...Array.from({ length: 13 }, (_, index) => repeat('panel', index + 1)),
  ];
  for (const types of layouts) {
    const result = arrange(types, width);
    expect(result.boxes).toHaveLength(types.length);
    expect(overlaps(result.boxes)).toBe(false);
    expect(holes(result), `${types} at ${width}`).toBeCloseTo(0, 6);
    for (const box of result.boxes) expect(box.left + box.width).toBeLessThanOrEqual(width + 0.01);
  }
});

it('shares cards between rows instead of leaving some alone', () => {
  const rows = (count, width) =>
    Object.values(Object.groupBy(arrange(repeat('tile', count), width).boxes, ({ top }) => top)).map((row) => row.length);
  expect(rows(8, 1070)).toEqual([4, 4]);
  expect(rows(7, 1070)).toEqual([4, 3]);
  expect(rows(6, 740)).toEqual([3, 3]);
  expect(rows(5, 282)).toEqual([2, 2, 1]);
});

it('gives cards in a row the same height', () => {
  const { boxes } = arrange(repeat('tile', 4), 1070, [90, 120, 100, 80]);
  expect(boxes.map(({ height }) => height)).toEqual([120, 120, 120, 120]);
});

it('puts panels beside a single large chart, which grows with them', () => {
  const { boxes } = arrange(['wide', 'panel', 'panel'], 1070, [300, 200, 250]);
  expect(boxes[0].height).toBe(200 + 16 + 250);
  expect(boxes[1].left).toBeGreaterThan(boxes[0].width);
  expect(boxes[2].left).toBe(boxes[1].left);
});

it('never makes an item smaller than its content', () => {
  const heights = [300, 120, 480, 90, 260, 310, 150, 220, 400, 130, 95];
  const { boxes } = arrange(['wide', ...repeat('panel', 10)], 1070, heights);
  for (const [index, box] of boxes.entries()) expect(box.height).toBeGreaterThanOrEqual(heights[index]);
});

it('keeps the columns after a small change', () => {
  const memory = new Map();
  const types = repeat('panel', 6);
  const lefts = (heights) => arrange(types, 1070, heights, undefined, memory).boxes.map(({ left }) => left);
  const before = lefts([200, 210, 190, 200, 195, 205]);
  expect(lefts([205, 200, 200, 195, 210, 190])).toEqual(before);
});

it('keeps natural heights and the columns while editing when not justified', () => {
  const memory = new Map();
  const settings = { justify: false };
  const first = arrange(repeat('panel', 4), 700, [100, 300, 100, 100], settings, memory).boxes;
  const second = arrange(repeat('panel', 4), 700, [900, 300, 100, 100], settings, memory).boxes;
  expect(second.map(({ left }) => left)).toEqual(first.map(({ left }) => left));
  expect(second.map(({ height }) => height)).toEqual([900, 300, 100, 100]);
});

it('handles nothing to show', () => {
  expect(arrange([], 500)).toMatchObject({ boxes: [], height: 0 });
});
