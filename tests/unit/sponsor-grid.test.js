// @vitest-environment jsdom

import { HOME_MIN_SPONSORS, selectSponsorCards, setupSponsorGrid } from '../../client/pages/home/sponsorGrid';

const thin = { columns: 1, rows: 1 };
const logo = { columns: 1, rows: 2 };
const large = { columns: 2, rows: 2 };
const shown = (cards, columns) => [...selectSponsorCards(cards, columns).keys()];

describe('home sponsor selection', () => {
  it('fills two rows, with two thin cards in each column beside a large one', () => {
    expect(shown([large, ...Array(14).fill(thin)], 5)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(shown([large, logo, ...Array(14).fill(thin)], 5)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const columns of [2, 3, 4, 5]) expect(shown(Array(18).fill(thin), columns)).toHaveLength(columns * 2);
  });

  it('makes a large card narrower rather than leaving it out for a lower tier', () => {
    expect([...selectSponsorCards([large, large, thin, thin], 3)]).toEqual([
      [0, 2],
      [1, 1],
    ]);
    expect([...selectSponsorCards([large, large, large, large, thin], 5)]).toEqual([
      [0, 2],
      [1, 2],
      [2, 1],
    ]);
  });

  it('skips cards that no longer fit and fills the space with thin ones', () => {
    expect(shown([large, thin, large, large, logo, thin, thin], 5)).toEqual([0, 1, 2, 5]);
  });

  it('shows six cards in a single column', () => {
    expect(shown([large, ...Array(17).fill(thin)], 1)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('keeps all cards when there are few, also ones wider than the grid', () => {
    expect(shown([thin, thin, thin], 5)).toEqual([0, 1, 2]);
    expect(shown([{ columns: 3, rows: 2 }], 2)).toEqual([0]);
    expect(shown([], 5)).toEqual([]);
  });
});

describe('home sponsor grid lifecycle', () => {
  let resize;
  let observer;
  let grid;
  let columns;
  let width;

  beforeEach(() => {
    columns = ' 180px  180px\t180px 180px 180px ';
    width = 940;
    observer = { observe: vi.fn(), disconnect: vi.fn() };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback) {
          resize = callback;
          this.observe = observer.observe;
          this.disconnect = observer.disconnect;
        }
      },
    );
    vi.stubGlobal('getComputedStyle', (element) =>
      element === grid
        ? { gridTemplateColumns: columns, columnGap: '10px' }
        : { gridColumnStart: `span ${element.dataset.span}`, gridRowStart: element.dataset.span === '2' ? 'span 2' : 'auto' },
    );
    grid = document.createElement('div');
    Object.defineProperty(grid, 'clientWidth', { get: () => width });
    for (let index = 0; index < 18; index += 1) {
      const card = document.createElement('div');
      card.dataset.span = '1';
      card.hidden = index >= HOME_MIN_SPONSORS;
      card.getBoundingClientRect = () => ({ width: card.hidden ? 0 : Number(card.dataset.span) * 190 - 10 });
      grid.append(card);
    }
    document.body.append(grid);
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  const visibleCount = () => [...grid.children].filter((card) => !card.hidden).length;

  it('fills immediately, recalculates on resize, and stops when aborted', () => {
    const lifecycle = new AbortController();
    setupSponsorGrid(grid, lifecycle.signal);
    expect(visibleCount()).toBe(10);
    expect(observer.observe).toHaveBeenCalledWith(grid);

    columns = '180px 180px 180px';
    width = 560;
    resize();
    expect(visibleCount()).toBe(6);

    lifecycle.abort();
    expect(observer.disconnect).toHaveBeenCalledOnce();
    columns = '180px 180px 180px 180px 180px';
    width = 940;
    resize();
    expect(visibleCount()).toBe(6);
  });

  it('measures tracks from wide cards when computed styles retain repeat/minmax', () => {
    columns = 'repeat(auto-fill, minmax(180px, 1fr))';
    for (const card of [...grid.children].slice(0, HOME_MIN_SPONSORS)) {
      card.dataset.span = '2';
    }
    setupSponsorGrid(grid, new AbortController().signal);
    // Two large cards, and a narrower one in the last column.
    expect(visibleCount()).toBe(3);
    expect([...grid.children].slice(0, 3).map((card) => card.style.gridColumn)).toEqual(['', '', 'span 1']);
  });

  it('waits for a detached or hidden grid to have a measurable layout', () => {
    grid.remove();
    columns = 'none';
    width = 0;
    setupSponsorGrid(grid, new AbortController().signal);
    expect(visibleCount()).toBe(HOME_MIN_SPONSORS);
    document.body.append(grid);
    resize();
    expect(visibleCount()).toBe(HOME_MIN_SPONSORS);
    columns = 'repeat(auto-fill, minmax(180px, 1fr))';
    width = 940;
    resize();
    expect(visibleCount()).toBe(10);
  });

  it('keeps the initial fallback when ResizeObserver is unavailable or the page already left', () => {
    const lifecycle = new AbortController();
    lifecycle.abort();
    setupSponsorGrid(grid, lifecycle.signal);
    expect(observer.observe).not.toHaveBeenCalled();
    vi.stubGlobal('ResizeObserver', undefined);
    expect(() => setupSponsorGrid(grid, new AbortController().signal)).not.toThrow();
    expect(visibleCount()).toBe(HOME_MIN_SPONSORS);
  });
});
