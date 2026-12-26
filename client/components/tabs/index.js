import './style.scss';
import { Button, Notice } from 'components/ui';
import { skeletonPanels } from 'components/ui/skeleton';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';

/**
 * @typedef {Object} TabDefinition
 * @property {string} id - Unique tab identifier
 * @property {string} label - Display text
 * @property {string} [group] - Heading shown above the first tab of each group in vertical layouts
 * @property {string} [icon] - Icon class name (e.g. 'shopping_bag')
 * @property {boolean} [visible=true] - Whether this tab is shown
 * @property {function|HTMLElement} [content] - Content element or factory returning element (sync or async)
 * @property {function():HTMLElement} [skeleton] - Shown until async content is there
 */

/**
 * Reusable tab component with two visual variants. For the tabs of a whole page use `SideTabs`, which styles `side`.
 *
 * @param {Object} props
 * @param {'pill'|'underline'|'side'} [props.variant='pill'] - Visual style
 * @param {string} [props.defaultActive] - Initially active tab ID (defaults to first visible)
 * @param {TabDefinition[]} props.tabs - Tab definitions
 * @param {Node|Node[]} [props.header] - Above the content of every tab
 * @param {function(string):void} [props.onSelect] - Called with tab id as soon as it is chosen
 * @param {function(string):void} [props.onChange] - Called with tab id once its content is there
 * @param {string} [props.className] - Additional CSS class on wrapper
 * @returns {Promise<HTMLElement>}
 */
export default async function Tabs({ variant = 'pill', defaultActive, tabs, header, onSelect, onChange, className }) {
  const visibleTabs = tabs.filter((t) => t.visible === undefined || t.visible);
  if (!visibleTabs.length) return <div />;

  const initialTab = defaultActive && visibleTabs.find((t) => t.id === defaultActive) ? defaultActive : visibleTabs[0].id;

  const activeTab = Reactive(initialTab);
  const contentRef = Ref();
  const loadedContent = {};
  /** Counts what was opened, so that a tab that loads slowly doesn't end up in another one. */
  let opened = 0;

  const content = <div ref={contentRef} className='tabs-content' />;
  const wrapper = (
    <div className={`tabs tabs--${variant}${className ? ` ${className}` : ''}`}>
      <div
        className='tabs-nav'
        role='tablist'
        aria-orientation='horizontal'
        on:click={(e) => {
          const btn = e.target.closest('.tab-btn');
          if (!btn) return;
          switchTab(btn.dataset.tab);
        }}
        on:keydown={onKeydown}
      >
        {variant === 'pill' && <span className='tabs-indicator' />}
        {visibleTabs.map((tab, index) => [
          tab.group && tab.group !== visibleTabs[index - 1]?.group && (
            <span className='tabs-group' role='presentation'>
              {tab.group}
            </span>
          ),
          <button
            type='button'
            role='tab'
            data-tab={tab.id}
            className={`tab-btn${tab.id === initialTab ? ' active' : ''}`}
            aria-selected={String(tab.id === initialTab)}
            tabIndex={tab.id === initialTab ? 0 : -1}
          >
            {tab.icon && <span className={`icon ${tab.icon}`} aria-hidden='true' />}
            <span className='tab-label'>{tab.label}</span>
          </button>,
        ])}
      </div>
      {header ? (
        <div className='tabs-main'>
          {header}
          {content}
        </div>
      ) : (
        content
      )}
    </div>
  );

  const nav = wrapper.querySelector('.tabs-nav');
  setTimeout(() => {
    updateLayout();
    revealActiveTab();
    initContent();
  }, 0);

  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(updateLayout);
    observer.observe(nav);
    if (variant === 'pill') {
      // Button widths also change when web fonts load.
      for (const btn of nav.querySelectorAll('.tab-btn')) observer.observe(btn);
    }
  }
  document.fonts?.ready.then(updateLayout);

  return wrapper;

  function updateLayout() {
    const vertical = getComputedStyle(nav).flexDirection.startsWith('column');
    nav.setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
    if (variant === 'pill') updateIndicator();
  }

  /** Scrolls a horizontal tab bar, and not the page, to the active tab. */
  function revealActiveTab() {
    const btn = nav.querySelector(`[data-tab="${activeTab.value}"]`);
    if (btn && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = btn.offsetLeft - (nav.clientWidth - btn.offsetWidth) / 2;
  }

  function onKeydown(e) {
    // Shortcuts of the browser, such as Alt and an arrow to go back.
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const buttons = [...nav.querySelectorAll('.tab-btn')];
    const index = buttons.indexOf(e.target.closest('.tab-btn'));
    const vertical = nav.getAttribute('aria-orientation') === 'vertical';
    const target = {
      [vertical ? 'ArrowDown' : 'ArrowRight']: buttons[(index + 1) % buttons.length],
      [vertical ? 'ArrowUp' : 'ArrowLeft']: buttons.at(index - 1),
      Home: buttons[0],
      End: buttons.at(-1),
    }[e.key];
    if (index === -1 || !target) return;
    e.preventDefault();
    target.focus();
    switchTab(target.dataset.tab);
  }

  function updateIndicator() {
    const nav = wrapper.querySelector('.tabs-nav');
    const indicator = nav?.querySelector('.tabs-indicator');
    const activeBtn = nav?.querySelector(`[data-tab="${activeTab.value}"]`);
    if (!indicator || !activeBtn) return;
    // offsetLeft and the indicator's `left: 0` share the nav's padding edge.
    indicator.style.transform = `translateX(${activeBtn.offsetLeft}px)`;
    indicator.style.width = `${activeBtn.offsetWidth}px`;
  }

  async function switchTab(tabId) {
    if (!tabId) return;
    activeTab.value = tabId;
    onSelect?.(tabId);

    const nav = wrapper.querySelector('.tabs-nav');
    if (nav) {
      for (const btn of nav.querySelectorAll('.tab-btn')) {
        const active = btn.dataset.tab === tabId;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
      }

      if (variant === 'pill') {
        updateIndicator();
      }
      revealActiveTab();
    }

    const shown = showContent(tabId);
    // Without content there is nothing to wait for: the page shows its own.
    if (visibleTabs.find(({ id }) => id === tabId).content === undefined || (await shown)) onChange?.(tabId);
  }

  /** @returns {Promise<boolean>} Whether the tab is still the open one */
  async function showContent(tabId) {
    const container = contentRef.el;
    const tab = visibleTabs.find(({ id }) => id === tabId);
    const number = ++opened;
    if (!container) return true;
    container.innerHTML = '';
    if (tab?.content === undefined) return true;

    let content;
    let loading;
    try {
      if (!(tabId in loadedContent)) loadedContent[tabId] = typeof tab.content === 'function' ? tab.content() : tab.content;
      loading = loadedContent[tabId];
      content = await withPlaceholder(container, loading, tab.skeleton);
    } catch (error) {
      console.error(`Could not load the tab ${tabId}`, error);
      // Loaded again the next time, unless that is going on already.
      if (loadedContent[tabId] === loading) delete loadedContent[tabId];
      content = (
        <div className='ui tabs-error'>
          <Notice tone='bad' role='alert' text='This could not be loaded. Try again, or reload the page.' />
          <Button icon='refresh' label='Try again' onclick={() => showContent(tabId)} />
        </div>
      );
    }
    if (number !== opened) return false;
    if (content) container.append(content);
    return true;
  }

  async function initContent() {
    // Another tab may have been chosen already.
    if (opened) return;
    if ((await showContent(initialTab)) && variant === 'pill') updateIndicator();
  }
}

/** Waits for the content of a tab, with a placeholder in its shape until then. */
async function withPlaceholder(container, content, skeleton = skeletonPanels) {
  if (typeof content?.then !== 'function') return content;
  const placeholder = <div className='ui tabs-loading'>{skeleton()}</div>;
  container.append(placeholder);
  try {
    return await content;
  } finally {
    placeholder.remove?.();
  }
}
