/**
 * The building blocks of the admin panel and of every page with cards, styled by style.scss inside `#admin` or `.ui`.
 * Use these instead of new panels, buttons or badges.
 * They create plain elements, so they work as JSX (`<Panel title='Users'>…</Panel>`) and as functions
 * (`Panel({ title: 'Users' }, [list])`). Other props, such as `onclick`, `dataset` or `aria-label`, go to the element.
 * See also `Card` (card.js) for numbers, `Segments` for choices, `createBoard` for the layout and skeleton.js for loading.
 */

/** @typedef {'good' | 'info' | 'warning' | 'bad' | 'accent'} Tone */

/**
 * A surface with an optional title.
 * @param {object} props
 * @param {string | Node} [props.title]
 * @param {string} [props.icon] Before the title
 * @param {string} [props.tab] The title opens this admin tab
 * @param {string} [props.href] The title opens this page
 * @param {string} [props.text] Below the title
 * @param {Node | Node[]} [props.controls] Beside the title
 * @param {Tone} [props.tone] Colors the border
 * @param {string} [props.tagName]
 * @param {Node[]} [children]
 */
export function Panel({ title, icon, tab, href, text, controls, tone, tagName = 'div', className, ...props }, children = []) {
  const heading = (title || controls) && PanelHeading({ title, icon, tab, href, text, controls });
  return create(tagName, ['panel', className], { ...props, dataset: { tone, ...props.dataset } }, [heading, children]);
}

export function PanelHeading({ title, icon, tab, href = tab && `/admin?tab=${tab}`, text, controls }) {
  const name = href ? create('a', 'panel-link', { href, dataset: { openTab: tab } }, [title]) : title;
  const heading = create('h3', '', {}, [icon && Icon(icon), name]);
  return create('div', 'panel-heading', {}, [create('div', '', {}, [heading, text && create('p', '', {}, [text])]), controls]);
}

/**
 * @param {object} props
 * @param {string} props.label
 * @param {string} [props.icon]
 * @param {'primary' | 'secondary' | 'danger' | 'quiet'} [props.variant] One primary button per panel at most
 * @param {boolean} [props.small]
 */
export function Button({ label, icon, variant = 'secondary', small, className, type = 'button', ...props }) {
  return create('button', ['ui-button', `ui-button--${variant}`, small && 'ui-button--small', className], { type, ...props }, [
    icon && Icon(icon),
    label,
  ]);
}

/** A button with an icon only. The label is its tooltip and is read by screen readers. */
export function IconButton({ icon, label, className, ...props }) {
  return create('button', ['row-action', icon && `icon ${icon}`, className], { type: 'button', title: label, 'aria-label': label, ...props });
}

/**
 * A state in one or two words. With `menu` it is a button that lets the state be changed.
 * @param {object} props
 * @param {string} props.text Shown with a capital letter
 * @param {Tone} [props.tone]
 * @param {boolean} [props.menu]
 */
export function Badge({ text, tone, icon, menu, tagName = menu ? 'button' : 'span', className, ...props }) {
  const content = [
    icon && create('span', `icon ${icon}`, { 'aria-hidden': 'true' }),
    `${text}`.charAt(0).toUpperCase() + `${text}`.slice(1),
    menu && create('span', 'chevron', { 'aria-hidden': 'true' }),
  ];
  return create(tagName, ['ui-badge', className], { ...(menu && { type: 'button' }), ...props, dataset: { tone, ...props.dataset } }, content);
}

/**
 * Names with their values.
 * @param {object} props
 * @param {{ name: string, value: string | number, note?: string, hint?: string, tone?: Tone, className?: string }[]} props.items
 * @param {boolean} [props.boxed] Each in a box of its own
 * @param {boolean} [props.rows] One per line, the name at the left and the value at the right
 */
export function Facts({ items, boxed, rows, className }) {
  return create(
    'dl',
    ['facts', boxed && 'facts--boxed', rows && 'facts--rows', className],
    {},
    items.map(({ name, value, note, hint, tone, className: itemClass }) =>
      create('div', [boxed && 'inset', itemClass], { title: hint, dataset: { tone } }, [
        create('dt', '', {}, [name]),
        create('dd', '', {}, [value]),
        note && create('dd', 'facts-note', {}, [note]),
      ]),
    ),
  );
}

/** Something to know before going on, or an error. */
export function Notice({ text, tone = 'warning', className, ...props }) {
  return create('p', ['notice', className], { ...props, dataset: { tone } }, [text]);
}

/** More about something, closed at first. */
export function Disclosure({ summary, className, ...props }, children = []) {
  return create('details', ['disclosure', className], props, [create('summary', '', {}, [summary]), children]);
}

/**
 * How much of something is used, as a bar.
 * @param {object} props
 * @param {number} props.value
 * @param {number} props.max
 * @param {string} props.label What is measured, for screen readers
 * @param {string} [props.text] The value in words, such as "41 GB of 80 GB"
 * @param {Tone} [props.tone]
 */
export function Meter({ value, max, label, text, tone, className }) {
  const share = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const bar = create('span');
  bar.style.width = `${share * 100}%`;
  return create(
    'div',
    ['meter', className],
    {
      role: 'meter',
      'aria-label': label,
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      'aria-valuenow': Math.round(share * 100),
      'aria-valuetext': text,
      dataset: { tone },
    },
    [bar],
  );
}

/** An on and off switch. */
export function Toggle({ label, className, ...props }) {
  return create('input', ['ui-toggle', className], { type: 'checkbox', role: 'switch', 'aria-label': label, ...props });
}

/**
 * Which line of a chart is which.
 * @param {object} props
 * @param {{ label: string, color: string }[]} props.series
 */
export function Legend({ series }) {
  const keys = series.map(({ label, color }) => {
    const key = create('span', 'legend-key', {}, [label]);
    key.style.setProperty('--series-color', color);
    return key;
  });
  return create('div', 'legend', {}, keys);
}

/** The controls of a list: choices, a search field, buttons. */
export function Toolbar({ className }, children = []) {
  return create('div', ['toolbar', className], {}, children);
}

/**
 * The pages of a list, right after the `.table-container` that they belong to. Changing the page moves nothing: the old rows
 * stay, dimmed, until the new ones are there, and the buttons stay where they were clicked, also if a page is shorter.
 * While it loads, both are disabled and show a loader. For that, call `start` before a request, and then `show` or `fail`.
 * Setting `currentPage.value` or `totalPages.value` updates the buttons.
 * @param {(page: number) => void} goTo
 */
export function createPagination(goTo) {
  let page = 1;
  let pages = 0;
  /** The page that is loading. It counts already, so that a refresh meanwhile loads it, not the last one. */
  let pending;
  let query;
  let pendingQuery;
  let width = 0;
  /** The button that was used, until its page is there. */
  let clicked;
  const turn = (step) => (event) => {
    clicked = event.currentTarget;
    goTo(page + step);
  };
  const previous = IconButton({ icon: 'navigate_before', label: 'Previous page', onclick: turn(-1) });
  const next = IconButton({ icon: 'navigate_next', label: 'Next page', onclick: turn(1) });
  const position = create('span', 'pagination-position', { tabIndex: -1 });
  const summary = create('small');
  const root = create('div', 'pagination', {}, [previous, position, next, summary]);
  // Rows have other heights when the list gets wider or narrower, such as on a phone that is turned, so nothing is kept.
  const sizes =
    typeof ResizeObserver === 'function' &&
    new ResizeObserver(([{ target }]) => {
      const { offsetWidth } = target;
      if (!offsetWidth || offsetWidth === width) return;
      if (width) target.style.minHeight = '';
      width = offsetWidth;
    });
  render();
  return {
    root,
    summary,
    start,
    show,
    fail,
    currentPage: {
      get value() {
        return pending ?? page;
      },
      set value(value) {
        page = value;
        render();
      },
    },
    totalPages: {
      get value() {
        return pages;
      },
      set value(value) {
        pages = value;
        render();
      },
    },
  };

  /**
   * A page is being loaded.
   * @param {number} nextPage
   * @param {string} [nextQuery] The search and filters. Space below the rows is only kept between pages of the same list
   */
  function start(nextPage, nextQuery) {
    pending = nextPage;
    pendingQuery = nextQuery;
    for (const element of [root, root.previousElementSibling]) element?.setAttribute('aria-busy', 'true');
    render();
  }

  function stop() {
    pending = undefined;
    for (const element of [root, root.previousElementSibling]) element?.removeAttribute('aria-busy');
    render();
    // A disabled button loses the focus. On the first and last page it stays disabled, so the page number gets it: with the
    // other button, the next Enter would go back again.
    if (clicked && [document.body, clicked].includes(document.activeElement)) {
      (clicked.disabled ? position : clicked).focus({ preventScroll: true });
    }
  }

  /**
   * Shows what was loaded.
   * @param {() => void} replaceRows
   */
  function show(replaceRows) {
    const list = root.previousElementSibling;
    const { top } = root.getBoundingClientRect();
    const sameList = pendingQuery === query;
    const inPlace = clicked && sameList && list && top >= 0 && top < window.innerHeight;
    // Until the new height is known, or the browser would scroll by itself when the page gets shorter.
    if (inPlace) list.style.minHeight = `${list.offsetHeight}px`;
    else if (list && !sameList) list.style.minHeight = '';
    stop();
    replaceRows();
    if (inPlace) keepPlace(list, top);
    if (list && sizes) sizes.observe(list);
    query = pendingQuery;
    clicked = undefined;
  }

  /** Scrolls by what the list got shorter or longer. If the page can't scroll that far up, the rest stays empty below the rows. */
  function keepPlace(list, top) {
    // With its border and scrollbar.
    const height = list.offsetHeight - list.clientHeight + (list.firstElementChild?.offsetHeight || 0);
    const shorter = Math.max(0, list.offsetHeight - height);
    const scrolled = Math.min(shorter, window.scrollY);
    if (scrolled) window.scrollBy({ top: -scrolled, behavior: 'instant' });
    list.style.minHeight = shorter > scrolled ? `${height + shorter - scrolled}px` : '';
    const moved = root.getBoundingClientRect().top - top;
    if (moved) window.scrollBy({ top: moved, behavior: 'instant' });
  }

  /**
   * The page could not be loaded, so the last one stays.
   * @param {string} [message] Below its rows
   */
  function fail(message) {
    stop();
    clicked = undefined;
    const table = root.previousElementSibling?.querySelector('table');
    if (!table || !message) return;
    for (const row of table.querySelectorAll('.skeleton-row, [data-load-error]')) row.remove();
    const cell = create('td', 'error-cell', { colSpan: table.tHead.rows[0].cells.length, role: 'alert' }, [message]);
    table.tBodies[0].append(create('tr', '', { dataset: { loadError: 'true' } }, [cell]));
  }

  function render() {
    const current = pending ?? page;
    position.textContent = `${current} / ${pages}`;
    // As wide as the last page, so that the buttons stay in place.
    position.style.minWidth = `${2 * `${pages}`.length + 2}ch`;
    previous.disabled = pending !== undefined || page <= 1;
    next.disabled = pending !== undefined || page >= pages;
  }
}

function Icon(name) {
  return create('span', ['icon', name], { 'aria-hidden': 'true' });
}

function create(tagName, className = '', { dataset = {}, ...props } = {}, children = []) {
  const node = document.createElement(tagName);
  const classes = [className].flat().filter(Boolean).join(' ');
  if (classes) node.className = classes;
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (name.includes('-') || name === 'role') node.setAttribute(name, value);
    else node[name] = value;
  }
  for (const [name, value] of Object.entries(dataset)) if (value !== undefined && value !== '') node.dataset[name] = value;
  for (const child of [children].flat(Infinity)) {
    if (child !== undefined && child !== null && child !== false && child !== '') node.append(child);
  }
  return node;
}
