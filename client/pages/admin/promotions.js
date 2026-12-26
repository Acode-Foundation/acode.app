import './promotions.scss';
import { Badge, Button, Disclosure, IconButton, Panel, Toolbar } from 'components/ui';
import { emptyState } from 'components/ui/empty';
import confirm from '../../components/dialogs/confirm';
import Input from '../../components/input';
import createRefreshButton from '../../components/refreshButton';
import watchLive from './live';
import PromotionAnalytics, { destroyCharts, PromotionRequests } from './promotionAnalytics';

export default function Promotions({ signal } = {}) {
  const root = document.createElement('div');
  root.className = 'promotion-manager';
  let active = [];
  let archived = [];
  let requests = null;
  let ready = false;
  let busy = false;
  let changingStatus = false;
  const saved = new WeakMap();
  const editing = new WeakSet();
  const message = document.createElement('p');
  message.className = 'status-text';
  message.setAttribute('role', 'status');
  const requestsBox = document.createElement('div');
  requestsBox.className = 'promotion-requests-box';
  const activeList = document.createElement('div');
  activeList.className = 'panel-list';
  const archiveList = document.createElement('div');
  archiveList.className = 'panel-list';
  const add = Button({
    label: 'Add promotion',
    icon: 'add',
    variant: 'primary',
    onclick: () => {
      active.push({});
      render();
      activeList.lastElementChild?.querySelector('input')?.focus();
    },
  });
  const count = document.createElement('span');
  const actions = Toolbar({ className: 'promotion-toolbar' }, [count, add]);
  const history = Disclosure({ summary: 'Archived promotions', className: 'promotion-archive' }, [archiveList]);
  root.append(requestsBox, actions, message, activeList, history);
  const refresh = createRefreshButton({
    label: 'Refresh promotions',
    onRefresh: load,
    signal,
    canRefresh: () => !busy && !changingStatus && !hasEdits(),
  });
  root.refreshButton = refresh.button;
  root.help = [
    'Select Clicks or Impressions on a promotion to choose what its chart and lists show.',
    'Click rate is clicks per impression, on days when impressions were counted. Older app versions report clicks but no impressions.',
  ];
  signal?.addEventListener('abort', () => destroyCharts(root), { once: true });
  watchLive({ topic: 'promotions', isActive: () => ready && !busy && root.isConnected, onData: showCounts, signal });
  refresh.run(false);
  return root;

  function snapshot(promotion) {
    return JSON.stringify(['label', 'url', 'icon', 'link_text', 'archived'].map((key) => promotion[key] || ''));
  }
  function remember(promotion) {
    saved.set(promotion, { fields: snapshot(promotion), values: { ...promotion } });
  }
  function isDirty(promotion) {
    return saved.get(promotion)?.fields !== snapshot(promotion);
  }
  function hasEdits() {
    return [...active, ...archived].some((promotion) => isDirty(promotion) || editing.has(promotion));
  }
  function slotCount() {
    return active.length;
  }
  function render() {
    if (signal?.aborted) return;
    const drafts = active.filter((row) => !row.id).length;
    count.textContent = `${slotCount()} / 3 slots${drafts ? ` · ${drafts} unsaved` : ''}`;
    add.disabled = !ready || busy || slotCount() >= 3;
    refresh.updateDisabled();
    destroyCharts(root);
    if (ready) requestsBox.replaceChildren(PromotionRequests(requests));
    activeList.replaceChildren(...active.map((promotion) => card(promotion, false)));
    archiveList.replaceChildren(...archived.map((promotion) => card(promotion, true)));
    if (ready && !active.length) {
      activeList.replaceChildren(
        emptyState({ icon: 'bullhorn', title: 'No active promotions', text: 'Add one to see its impressions, clicks and click rate here.' }),
      );
    }
    if (ready && !archived.length) archiveList.textContent = 'No archived promotions.';
  }
  /** Updates the numbers in place, so open editors and unsaved text are left alone. */
  function showCounts(counts) {
    requests = counts.requests;
    const analytics = new Map(counts.promotions.map((row) => [row.id, row.analytics]));
    for (const promotion of [...active, ...archived]) {
      if (!analytics.has(promotion.id)) continue;
      promotion.analytics = analytics.get(promotion.id);
      // Cancelling an edit restores these values.
      saved.get(promotion).values.analytics = promotion.analytics;
      const section = articleFor(promotion)?.querySelector('.promotion-analytics');
      if (section && !section.update(promotion.analytics)) section.replaceWith(PromotionAnalytics(promotion.analytics, promotion.id));
    }
    const shown = requestsBox.firstElementChild;
    if (shown && !shown.update(requests)) {
      destroyCharts(requestsBox);
      requestsBox.replaceChildren(PromotionRequests(requests));
    }
  }
  function card(promotion, isArchived) {
    const isEditing = !promotion.id || editing.has(promotion);
    const article = Panel({ tagName: 'article', className: 'promotion-card' });
    const save = Button({
      label: 'Save changes',
      variant: 'primary',
      className: 'promotion-save',
      disabled: busy || !isDirty(promotion),
      onclick: () => persist(promotion, article),
    });
    const cardActions = document.createElement('div');
    cardActions.className = 'actions';
    cardActions.hidden = !isEditing;
    const cancel = Button({
      label: 'Cancel',
      variant: 'quiet',
      disabled: busy,
      onclick: () => {
        if (promotion.id) Object.assign(promotion, saved.get(promotion).values);
        else active = active.filter((row) => row !== promotion);
        editing.delete(promotion);
        message.textContent = '';
        render();
        if (promotion.id) articleFor(promotion)?.querySelector('.promotion-edit')?.focus();
        else add.focus();
      },
    });
    cardActions.append(cancel, save);
    const fields = document.createElement('div');
    fields.className = 'promotion-fields';
    fields.hidden = !isEditing;
    article.dataset.promotionId = promotion.id || '';
    const preview = document.createElement('img');
    preview.alt = 'Promotion icon';
    preview.width = 40;
    preview.height = 40;
    preview.referrerPolicy = 'no-referrer';
    function iconUrl(value) {
      try {
        const url = new URL(value);
        if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
      } catch {
        /* Incomplete URLs should not start image requests. */
      }
      return '';
    }
    function updatePreview(value) {
      const url = iconUrl(value);
      if (url) preview.setAttribute('src', url);
      else preview.removeAttribute('src');
      preview.style.visibility = url ? 'visible' : 'hidden';
    }
    updatePreview(promotion.icon);
    preview.onerror = () => {
      preview.style.visibility = 'hidden';
    };
    const cardHeader = document.createElement('div');
    cardHeader.className = 'promotion-card-header';
    const identity = document.createElement('div');
    identity.className = 'promotion-identity';
    const name = document.createElement('h3');
    name.textContent = promotion.label || 'New promotion';
    let state = isArchived ? { text: 'Archived' } : { text: 'Active', tone: 'good' };
    if (!promotion.id) state = { text: 'Unsaved draft', tone: 'warning' };
    const titleRow = document.createElement('div');
    titleRow.className = 'promotion-title-row';
    titleRow.append(name, Badge({ ...state, className: 'promotion-state' }));
    identity.append(titleRow);
    cardHeader.append(preview, identity);
    for (const [key, title] of [
      ['label', 'Title'],
      ['url', 'Destination URL'],
      ['icon', 'Icon URL'],
      ['link_text', 'Description'],
    ]) {
      const inputRef = {};
      const type = key === 'url' || key === 'icon' ? 'url' : 'text';
      const field = Input({
        inputRef,
        name: key,
        label: title,
        placeholder: title,
        type,
        value: promotion[key] || '',
        required: true,
        maxlength: type === 'url' ? 2048 : 300,
      });
      const input = inputRef.el;
      input.disabled = isArchived || busy;
      input.oninput = () => {
        promotion[key] = input.value;
        if (key === 'label') name.textContent = input.value || 'New promotion';
        save.disabled = busy || !isDirty(promotion);
      };
      if (key === 'icon') {
        const validate = () =>
          input.setCustomValidity(
            input.value && !iconUrl(input.value) ? 'Enter a complete HTTP or HTTPS image URL without a username or password.' : '',
          );
        input.addEventListener('input', validate);
        input.onchange = () => {
          validate();
          updatePreview(input.value);
          if (input.value && !input.validity.valid) input.reportValidity();
        };
        validate();
      }
      fields.append(field);
    }
    const controls = document.createElement('div');
    controls.className = 'promotion-controls';
    if (promotion.id && !isArchived) {
      const edit = iconButton(`Edit ${promotion.label}`, 'edit', () => {
        editing.add(promotion);
        render();
        articleFor(promotion)?.querySelector('input')?.focus();
      });
      edit.classList.add('promotion-edit');
      edit.disabled = busy;
      edit.hidden = isEditing;
      controls.append(edit);
    }
    if (promotion.id) {
      const changeStatus = async () => {
        if (busy || changingStatus) return;
        changingStatus = true;
        refresh.updateDisabled();
        try {
          if (!isArchived && !(await confirm(`Archive “${promotion.label}”?`, 'You can restore it later. Its analytics will be kept.'))) return;
          if (busy || signal?.aborted) return;
          await persist(promotion, null, { ...saved.get(promotion).values, archived: Number(!isArchived) });
        } finally {
          changingStatus = false;
          refresh.updateDisabled();
        }
      };
      const action = isArchived
        ? Button({ label: 'Restore', small: true, onclick: changeStatus })
        : iconButton(`Archive ${promotion.label}`, 'archive', changeStatus);
      action.disabled = busy || isEditing || (isArchived && slotCount() >= 3);
      if (isArchived && slotCount() >= 3) action.title = 'Archive an active promotion to free a slot first.';
      controls.append(action);
    }
    cardHeader.append(controls);
    const description = document.createElement('p');
    description.className = 'promotion-description';
    description.textContent = promotion.link_text || '';
    const destination = document.createElement('a');
    destination.className = 'promotion-destination';
    const url = iconUrl(promotion.url);
    if (url) {
      destination.href = url;
      destination.target = '_blank';
      destination.rel = 'noopener noreferrer';
      destination.textContent = new URL(url).hostname;
      destination.title = url;
    }
    const details = document.createElement('div');
    details.className = 'promotion-details';
    details.hidden = isEditing;
    details.append(description, destination);
    identity.append(details);
    article.append(cardHeader, fields, cardActions);
    if (promotion.id) article.append(PromotionAnalytics(promotion.analytics, promotion.id));
    return article;
  }
  function articleFor(promotion) {
    if (!promotion.id) return activeList.children[active.indexOf(promotion)];
    return [...root.querySelectorAll('.promotion-card')].find((article) => article.dataset.promotionId === String(promotion.id));
  }
  function iconButton(label, icon, action) {
    const element = IconButton({ label, onclick: action });
    const paths = {
      edit: '<path d="m16 3 5 5-12 12-6 1 1-6Z M14 5l5 5"/>',
      archive: '<path d="M4 8v13h16V8 M3 3h18v5H3Z M9 12h6"/>',
    };
    element.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[icon]}</svg>`;
    return element;
  }
  /** Promotions can still be managed without these counts. */
  async function loadRequests() {
    try {
      const response = await fetch('/api/admin/promotions/requests', { signal });
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }
  async function load() {
    busy = true;
    // Keep the current view still while the request runs; only disable its controls.
    for (const control of root.querySelectorAll('button, input')) control.disabled = true;
    const expanded = [...root.querySelectorAll('.promotion-card')]
      .filter((card) => card.querySelector('.promotion-analytics.is-expanded'))
      .map((card) => card.dataset.promotionId);
    if (!ready) {
      message.textContent = 'Loading promotions…';
      render();
    }
    try {
      const [responses, requestCounts] = await Promise.all([
        Promise.all([fetch('/api/admin/promotions', { signal }), fetch('/api/admin/promotions?status=archived', { signal })]),
        loadRequests(),
      ]);
      if (responses.some((response) => !response.ok)) throw new Error('Failed to load promotions. Refresh to try again.');
      const lists = await Promise.all(responses.map((response) => response.json()));
      if (!lists.every(Array.isArray)) throw new Error('Invalid promotion response');
      if (signal?.aborted) return false;
      [active, archived] = lists;
      requests = requestCounts;
      ready = true;
      for (const promotion of [...active, ...archived]) remember(promotion);
      message.textContent = '';
      return true;
    } catch (error) {
      if (!signal?.aborted) message.textContent = error.message;
      return false;
    } finally {
      busy = false;
      if (!signal?.aborted) {
        render();
        for (const card of root.querySelectorAll('.promotion-card')) {
          if (expanded.includes(card.dataset.promotionId)) card.querySelector('.promotion-analytics-toggle')?.click();
        }
      }
    }
  }
  async function persist(promotion, article, payload = promotion) {
    for (const input of article?.querySelectorAll('input') || []) if (!input.reportValidity()) return;
    busy = true;
    render();
    try {
      const response = await fetch('/api/admin/promotions', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ promotion: payload }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || 'Failed to save promotion');
      const updated = data?.promotion;
      if (
        !updated?.id ||
        typeof updated.id !== 'string' ||
        (promotion.id && updated.id !== promotion.id) ||
        !['label', 'url', 'icon', 'link_text'].every((key) => typeof updated[key] === 'string') ||
        ![0, 1].includes(updated.archived)
      )
        throw new Error('Unexpected server response. Reload the page to check whether your changes were saved.');
      Object.assign(promotion, data.promotion);
      if (promotion.archived && active.includes(promotion)) {
        active = active.filter((row) => row !== promotion);
        archived.push(promotion);
      } else if (!promotion.archived && archived.includes(promotion)) {
        archived = archived.filter((row) => row !== promotion);
        active.push(promotion);
      }
      remember(promotion);
      editing.delete(promotion);
      if (promotion.archived) history.open = true;
      message.textContent = 'Promotion saved.';
      if (!article) message.textContent = promotion.archived ? 'Promotion archived.' : 'Promotion restored.';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      busy = false;
      render();
      if (root.isConnected) {
        const card = articleFor(promotion);
        if (editing.has(promotion) || !promotion.id) card?.querySelector('input')?.focus();
        else card?.querySelector('.promotion-controls button:not([hidden])')?.focus();
      }
    }
  }
}
