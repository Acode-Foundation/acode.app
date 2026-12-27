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
 */
export function Facts({ items, boxed, className }) {
  return create(
    'dl',
    ['facts', boxed && 'facts--boxed', className],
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
 * The pages of a list. Setting `currentPage.value` or `totalPages.value` updates the buttons.
 * @param {(page: number) => void} goTo
 */
export function createPagination(goTo) {
  let page = 1;
  let pages = 0;
  const previous = IconButton({ icon: 'navigate_before', label: 'Previous page', onclick: () => goTo(page - 1) });
  const next = IconButton({ icon: 'navigate_next', label: 'Next page', onclick: () => goTo(page + 1) });
  const position = create('span');
  const summary = create('small');
  const root = create('div', 'pagination', {}, [previous, position, next, summary]);
  render();
  return {
    root,
    summary,
    currentPage: {
      get value() {
        return page;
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

  function render() {
    position.textContent = `${page} / ${pages}`;
    previous.disabled = page <= 1;
    next.disabled = page >= pages;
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
