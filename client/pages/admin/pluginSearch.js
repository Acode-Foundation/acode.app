/**
 * Suggests plugins below a text field.
 * @param {HTMLInputElement} input
 * @param {object} options
 * @param {(plugin: { id: string, name: string }) => void} options.onPick
 * @param {AbortSignal} options.signal
 */
export default function pluginSearch(input, { onPick, signal }) {
  let timer;
  let request;
  let list;
  signal.addEventListener('abort', close, { once: true });
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'false');

  input.addEventListener('input', () => {
    close();
    const query = input.value.trim();
    if (query.length < 2) return;
    timer = setTimeout(() => search(query), 300);
  });
  // Later than a click on a suggestion.
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.addEventListener('keydown', (event) => {
    if (!list) return;
    const items = [...list.children];
    const active = items.findIndex((item) => item.classList.contains('active'));
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) {
      event.preventDefault();
      items[active]?.classList.remove('active');
      const next = items[(active + step + items.length) % items.length] || items.at(-1);
      next.classList.add('active');
      next.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      (items[active] || items[0]).pick();
    } else if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  });

  async function search(query) {
    request = new AbortController();
    try {
      const res = await fetch(`/api/admin/plugins/search?q=${encodeURIComponent(query)}`, { signal: request.signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const plugins = await res.json();
      if (plugins.length && document.activeElement === input) open(plugins);
    } catch (error) {
      if (error.name !== 'AbortError') console.error('Failed to search plugins', error);
    }
  }

  function open(plugins) {
    list = (
      <div className='mode-autocomplete' role='listbox'>
        {plugins.map((plugin) => (
          <div className='mode-autocomplete-item' role='option' data-id={plugin.id}>
            {plugin.name} <small>{plugin.id}</small>
          </div>
        ))}
      </div>
    );
    for (const [index, item] of [...list.children].entries()) {
      item.pick = () => {
        input.value = '';
        close();
        onPick(plugins[index]);
        input.focus();
      };
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        item.pick();
      });
    }
    input.closest('.custom-input').append(list);
    input.setAttribute('aria-expanded', 'true');
  }

  function close() {
    clearTimeout(timer);
    request?.abort();
    list?.remove();
    list = null;
    input.setAttribute('aria-expanded', 'false');
  }
}
