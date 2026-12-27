import './style.scss';
import Tabs from 'components/tabs';
import { refract } from 'lib/glass';
import pageSignal from 'lib/pageSignal';
import Hero from './hero';

/** As many as fit beside each other on a phone. */
const BAR_SIZE = 5;

/**
 * The tabs of a whole page, on the admin panel, the profile and plugins: a menu in a column of its own on wide screens,
 * and a bar at the bottom of small ones. If the bar is too small for all tabs, it has the `shortcuts` and a button that
 * opens the menu as a sheet. Links with `data-open-tab` in the page open that tab.
 * @param {object} props
 * @param {string} props.label For screen readers
 * @param {import('components/tabs').TabDefinition[]} props.tabs Each with an `icon` and a `group`
 * @param {string} [props.defaultActive]
 * @param {(id: string) => void} [props.onChange]
 * @param {Node | Node[]} [props.header] Above the content of every tab, beside the menu
 * @param {{ image: HTMLImageElement, title: HTMLElement }} [props.hero] Both from the `header`. They stay in view at the menu when
 *   the header is scrolled away
 * @param {[id: string, label: string][]} [props.shortcuts] Needed for more than five tabs
 * @param {boolean} [props.loading] Only for the looks, while the page loads: nothing in it can be used
 */
export default function SideTabs({ label, tabs, defaultActive, onChange, header, hero, shortcuts, loading }) {
  const visible = tabs.filter((tab) => tab.visible === undefined || tab.visible);
  const all = visible.length <= BAR_SIZE;
  const inBar = all ? visible : shortcuts.map(([id, shortLabel]) => ({ ...visible.find((tab) => tab.id === id), label: shortLabel }));
  let shown = visible.some(({ id }) => id === defaultActive) ? defaultActive : visible[0]?.id;

  let sheet;

  const menu = !all && (
    <button type='button' data-shortcut='menu' aria-expanded='false' onclick={() => toggle(!root.classList.contains('menu-open'))}>
      <span className='icon menu' aria-hidden='true' />
      Menu
    </button>
  );
  const bar = (
    <nav className='mobile-nav' aria-label={label}>
      {inBar.map(({ id, icon, label: name }) => (
        <button type='button' data-shortcut={id} onclick={() => root.querySelector(`[data-tab="${id}"]`)?.click()}>
          <span className={`icon ${icon}`} aria-hidden='true' />
          <span className='tab-label'>{name}</span>
        </button>
      ))}
      {menu}
    </nav>
  );
  const root = (
    <div className='side-tabs'>
      <Tabs variant='side' defaultActive={shown} tabs={visible} header={header} onSelect={selected} onChange={changed} />
      {hero && <Hero {...hero} />}
      <div className='mobile-nav-backdrop' onclick={() => toggle(false)} />
      {bar}
    </div>
  );

  mark(shown);
  if (loading) {
    root.inert = true;
    return root;
  }
  refract(bar);
  root.addEventListener('click', onClick);
  document.addEventListener('keydown', onEscape, { signal: pageSignal() });
  return root;

  /** At once, and not when its content is there: someone may be reading by then. */
  function selected(id) {
    if (id !== shown) window.scrollTo(0, 0);
    shown = id;
    mark(id);
  }

  function changed(id) {
    // Another page may have been opened while the tab loaded, and the address is that of the other page.
    if (root.isConnected) onChange?.(id);
  }

  function onClick(event) {
    if (event.target.closest('.tab-btn')) {
      toggle(false);
      return;
    }
    // Cards and titles that open a tab are links, so they also work in a new browser tab.
    const link = event.target.closest('[data-open-tab]');
    if (!link) return;
    // The router would load the whole page again.
    event.stopPropagation();
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
    event.preventDefault();
    root.querySelector(`[data-tab="${link.dataset.openTab}"]`)?.click();
  }

  function onEscape({ key }) {
    if (key !== 'Escape' || !root.classList.contains('menu-open')) return;
    toggle(false);
    menu.focus();
  }

  function toggle(open) {
    if (!menu) return;
    if (open && !sheet) sheet = refract(root.querySelector('.tabs-nav'));
    root.classList.toggle('menu-open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (open) root.querySelector('.tab-btn.active')?.focus({ preventScroll: true });
  }

  function mark(id) {
    const current = inBar.some((tab) => tab.id === id) ? id : 'menu';
    bar.style.setProperty('--count', bar.children.length);
    for (const button of bar.children) {
      if (button.dataset.shortcut === current) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    bar.style.setProperty(
      '--shown',
      [...bar.children].findIndex((button) => button.dataset.shortcut === current),
    );
  }
}
