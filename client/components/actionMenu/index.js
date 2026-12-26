import './style.scss';
import { refract } from 'lib/glass';
import Router from 'lib/Router';

const GAP = 4;
const EDGE = 10;

/**
 * A button with three dots that opens a small menu. It also works inside of a link, such as a card.
 * @param {object} props
 * @param {string} props.label What the menu is for, for screen readers
 * @param {{ icon: string, text: string, danger?: boolean, onclick: () => void }[]} props.actions
 */
export default function ActionMenu({ label, actions }) {
  let close;
  const button = <button type='button' className='action-menu-button' title={label} aria-label={label} aria-haspopup='menu' aria-expanded='false' />;
  button.onclick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (close) close();
    else open();
  };
  return button;

  function open() {
    // Takes the first tap outside of the menu, so that it doesn't open what is below.
    const mask = <div className='action-menu-mask' onclick={() => close()} />;
    const menu = (
      <div className='action-menu' role='menu' aria-label={label} onkeydown={onkeydown}>
        {actions.map(({ icon, text, danger, onclick }) => (
          <button
            type='button'
            role='menuitem'
            className={danger ? 'is-danger' : ''}
            onclick={() => {
              close();
              onclick();
            }}
          >
            <span className={`icon ${icon}`} aria-hidden='true' />
            {text}
          </button>
        ))}
      </div>
    );
    const items = [...menu.children];
    refract(menu);
    document.body.append(mask, menu);
    place(menu);
    button.setAttribute('aria-expanded', 'true');
    items[0].focus({ preventScroll: true });
    window.addEventListener('scroll', closeQuietly, { passive: true });
    window.addEventListener('resize', closeQuietly);
    Router.on('navigate', closeQuietly);

    close = (restoreFocus = true) => {
      close = null;
      window.removeEventListener('scroll', closeQuietly);
      window.removeEventListener('resize', closeQuietly);
      Router.off('navigate', closeQuietly);
      mask.remove();
      menu.remove();
      button.setAttribute('aria-expanded', 'false');
      if (restoreFocus) button.focus({ preventScroll: true });
    };

    function onkeydown(event) {
      const index = items.indexOf(document.activeElement);
      const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: -1 }[event.key];
      if (next !== undefined) items.at(next % items.length).focus();
      else if (event.key === 'Escape' || event.key === 'Tab') close();
      else return;
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function closeQuietly() {
    close?.(false);
  }

  /** Below the button and in line with its right edge, or above it if there is no room. */
  function place(menu) {
    const { top, right, bottom } = button.getBoundingClientRect();
    const { offsetWidth, offsetHeight } = menu;
    const above = bottom + GAP + offsetHeight > window.innerHeight - EDGE;
    menu.style.left = `${Math.max(EDGE, right - offsetWidth)}px`;
    menu.style.top = `${above ? top - GAP - offsetHeight : bottom + GAP}px`;
    menu.style.transformOrigin = above ? 'bottom right' : 'top right';
  }
}
