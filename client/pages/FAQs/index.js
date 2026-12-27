import './style.scss';
import AjaxForm from 'components/ajaxForm';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import Tabs from 'components/tabs';
import Ref from 'html-tag-js/ref';
import { isIOSSource } from 'lib/appSource';
import { getLoggedInUser } from 'lib/helpers';
import { handleAnchorLinks, renderMarkdown } from 'lib/markdown';
import { applyErrorMetadata, applyPageMetadata, resolveRouteMetadata } from 'lib/pageMetadata';
import Router from 'lib/Router';
import { faqMetadata, hashString, verifiedCategory } from '../../../shared/faqs';

const platformLabels = { both: 'Both', android: 'Android', ios: 'iOS' };

export default async function FAQs({ initialDetail, mode, oldQ, a, qHash, oldCategory, oldPlatform = 'both' }) {
  const pathname = window.location.pathname;
  const isUpdate = mode === 'update';
  const userRequest = getLoggedInUser().catch(() => null);
  const form = Ref();
  const fromIOS = isIOSSource();
  let selectedPlatform = fromIOS ? 'ios' : '';
  let selectedCategory = '';
  let currentSearch = '';
  let searchTimeout;
  /** Answers of closed questions, which are rendered while the page is idle: all at once they keep phones busy. */
  let waiting = [];
  let filling = false;
  /** The question that the page is opened for. Open from the start, so that its answer is there when the page scrolls to it. */
  let openedFaq = null;

  const single = qHash && !isUpdate && !fromIOS;
  let partialList = false;
  let categories;
  try {
    const res = await fetch(single ? `/api/faqs?id=${encodeURIComponent(qHash)}` : '/api/faqs?categories=1');
    if (single && res.status === 404) categories = [];
    else {
      if (res.ok === false) throw new Error('Could not load FAQs.');
      const data = await res.json();
      categories = single ? [data] : [...data, verifiedCategory()];
    }
  } catch (error) {
    if (initialDetail) return initialDetail;
    applyErrorMetadata(pathname, 'Unable to load FAQs');
    if (qHash || isUpdate) return <div className='error'>{error.message}</div>;
    partialList = true;
    categories = [verifiedCategory()];
  }
  const isAdmin = !partialList && !!(await userRequest)?.isAdmin;

  if (initialDetail && !qHash && !isUpdate && window.location.pathname === pathname) applyPageMetadata(resolveRouteMetadata(pathname));

  const linkedCategory = qHash ? categories.find((category) => category.faqs.some((faq) => hashString(faq.q) === qHash)) : null;
  const linkedFaq = linkedCategory?.faqs.find((faq) => hashString(faq.q) === qHash);
  if (qHash && !isUpdate && (linkedFaq || !fromIOS)) {
    if (!linkedFaq) {
      applyErrorMetadata(`/faqs/${qHash}`, 'Question not found');
      return (
        <section id='faqs'>
          <div className='page-head'>
            <h1>Question not found</h1>
          </div>
          <a href='/faqs'>All FAQs</a>
        </section>
      );
    }
    if (window.location.pathname.replace(/\/$/, '') === `/faqs/${qHash}`) {
      applyPageMetadata({ ...resolveRouteMetadata(window.location.pathname), ...faqMetadata(linkedFaq) });
    }
    if (!fromIOS) {
      return (
        <section id='faqs'>
          <div className='page-head'>
            <h1>{linkedFaq.q}</h1>
            <p>
              <a href='/faqs'>All FAQs</a>
            </p>
          </div>
          <FAQ faq={linkedFaq} category={linkedCategory} open={true} detail={true} />
        </section>
      );
    }
  }
  // An explicit FAQ link takes precedence over the default platform filter.
  if (['ios', 'android'].includes(linkedFaq?.platform)) selectedPlatform = linkedFaq.platform;

  const search = (
    <Input type='search' name='faq-search' label='Search' placeholder='e.g. terminal, git, refund...' autocomplete='off' oninput={handleSearch} />
  );
  const status = <p className='faq-status' role='status' />;
  const list = <div className='faq-list' />;
  const chips = <nav className='faq-chips' aria-label='Topics' />;
  const platformFilters = (
    <div className='faq-platform-filters' role='group' aria-label='Filter by platform'>
      {['ios', 'android'].map((platform) => (
        <button type='button' data-platform={platform} aria-pressed={String(selectedPlatform === platform)} onclick={() => togglePlatform(platform)}>
          {platformLabels[platform]}
        </button>
      ))}
    </div>
  );

  const onKeydown = (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
    e.preventDefault();
    search.querySelector('input').focus();
  };
  document.addEventListener('keydown', onKeydown);
  const offNavigate = () => {
    document.removeEventListener('keydown', onKeydown);
    waiting = [];
    Router.off('navigate', offNavigate);
  };
  Router.on('navigate', offNavigate);

  if (isUpdate) {
    form.on('ref', (el) => setTimeout(() => el.scrollIntoView(), 0));
  }

  const faqForm = isAdmin ? await FAQForm() : null;
  openedFaq = linkedFaq;
  render();
  openedFaq = null;
  if (linkedFaq) setTimeout(() => list.querySelector(`#faqs-${qHash}`)?.scrollIntoView({ block: 'start' }), 100);

  return (
    <section id='faqs'>
      <div className='faq-hero'>
        <div className='page-head'>
          <h1>How can we help?</h1>
          <p>{partialList ? 'Some answers are temporarily unavailable.' : 'Quick answers about the editor, terminal, plugins and publishing.'}</p>
        </div>
        <div className='faq-toolbar'>
          {search}
          {fromIOS ? null : platformFilters}
        </div>
      </div>
      {chips}
      {faqForm}
      {status}
      {list}
      <aside className='faq-help'>
        <div>
          <h2>Still stuck?</h2>
          <p>Ask the community or reach us directly.</p>
        </div>
        <nav>
          <a href='https://discord.gg/vVxVWYUAWD' target='_blank' rel='noreferrer'>
            Discord
          </a>
          <a href='https://t.me/foxdebug_acode' target='_blank' rel='noreferrer'>
            Telegram
          </a>
          <a href='https://github.com/acode-foundation/acode/issues' target='_blank' rel='noreferrer'>
            GitHub issues
          </a>
          <a href='/contact'>Contact us</a>
        </nav>
      </aside>
    </section>
  );

  function handleSearch(e) {
    clearTimeout(searchTimeout);
    currentSearch = e.target.value.trim().toLowerCase();
    searchTimeout = setTimeout(render, 200);
  }

  function togglePlatform(platform) {
    selectedPlatform = selectedPlatform === platform ? '' : platform;
    for (const button of platformFilters.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.platform === selectedPlatform));
    }
    render();
  }

  function selectCategory(id) {
    selectedCategory = selectedCategory === id ? '' : id;
    render();
  }

  function matches(faq) {
    const platformOk = !selectedPlatform || !faq.platform || faq.platform === 'both' || faq.platform === selectedPlatform;
    return platformOk && (!currentSearch || `${faq.q}\n${faq.a}`.toLowerCase().includes(currentSearch));
  }

  function fillLater(fill) {
    waiting.push(fill);
    if (!filling) whenIdle(fillWaiting);
    filling = true;
  }

  function fillWaiting() {
    const end = Date.now() + 8;
    while (waiting.length && Date.now() < end) waiting.shift()();
    filling = waiting.length > 0;
    if (filling) whenIdle(fillWaiting);
  }

  function render() {
    waiting = [];
    const visible = categories.map((category) => ({ ...category, faqs: category.faqs.filter(matches) }));
    // A search can empty the selected topic; fall back to all topics rather than showing nothing.
    if (selectedCategory && !visible.some((category) => category.id === selectedCategory && category.faqs.length)) selectedCategory = '';

    // Chips are rebuilt as counts change; keep keyboard focus on the same topic.
    const focusedTopic = chips.contains(document.activeElement) ? document.activeElement.dataset.topic : null;
    chips.replaceChildren(
      <button type='button' data-topic='' aria-pressed={String(!selectedCategory)} onclick={() => selectCategory('')}>
        All
      </button>,
      ...visible
        .filter((category) => category.faqs.length)
        .map((category) => (
          <button
            type='button'
            data-topic={category.id}
            aria-pressed={String(selectedCategory === category.id)}
            onclick={() => selectCategory(category.id)}
          >
            {category.name}
            <span>{category.faqs.length}</span>
          </button>
        )),
    );
    if (focusedTopic !== null && focusedTopic !== undefined) {
      [...chips.children].find((chip) => chip.dataset.topic === focusedTopic)?.focus({ preventScroll: true });
    }

    const shown = visible.filter((category) => category.faqs.length && (!selectedCategory || category.id === selectedCategory));
    const total = shown.reduce((sum, category) => sum + category.faqs.length, 0);
    status.textContent = currentSearch || selectedPlatform ? `${total} result${total === 1 ? '' : 's'}` : '';

    if (!total) {
      list.replaceChildren(
        <div className='faq-no-results'>
          <p>No answers match “{currentSearch || 'these filters'}”.</p>
          <p className='muted'>Try fewer words, or ask in the community below.</p>
        </div>,
      );
      return;
    }
    list.replaceChildren(
      ...shown.map((category) => (
        <div className='faq-group' id={`topic-${category.id}`}>
          <div className='faq-group-head'>
            <h2>{category.name}</h2>
            {category.description && <p>{category.description}</p>}
          </div>
          {category.faqs.map((faq) => (
            <FAQ faq={faq} category={category} open={faq === openedFaq || (!!currentSearch && total <= 5)} />
          ))}
        </div>
      )),
    );
  }

  function FAQ({ faq, category, open, detail }) {
    const id = hashString(faq.q);
    const platform = faq.platform || 'both';
    const answer = <div className='faq-answer' />;
    let filled = false;
    if (detail || open) fill();
    else fillLater(fill);
    return detail ? (
      <article className='faq-item'>
        <p>Platform: {platform === 'both' ? 'Android and iOS' : platformLabels[platform]}</p>
        {answer}
        {actions()}
      </article>
    ) : (
      <details className='faq-item' id={`faqs-${id}`} open={open} ontoggle={fill}>
        <summary onclick={fill}>
          <h3 id={id}>{faq.q}</h3>
          <span className='icon keyboard_arrow_down' aria-hidden='true' />
        </summary>
        {answer}
        {actions()}
      </details>
    );

    function fill() {
      if (filled) return;
      filled = true;
      answer.innerHTML = renderAnswer(faq.a);
      handleAnchorLinks(answer);
    }

    function actions() {
      return (
        <div className='faq-actions'>
          <button type='button' className='faq-copy' onclick={copyLink}>
            <span className='icon link' aria-hidden='true' />
            Copy link
          </button>
          {isAdmin && !category.builtin ? (
            <>
              <span className='faq-platform'>{platformLabels[platform]}</span>
              <button type='button' onclick={() => editFaq(faq.q, faq.a, category.id, platform)} title='Edit this FAQ' aria-label={`Edit ${faq.q}`}>
                <span className='icon create' aria-hidden='true' />
                Edit
              </button>
              <button type='button' onclick={() => deleteFaq(faq.q)} aria-label={`Delete ${faq.q}`} className='faq-delete'>
                <span className='icon delete' aria-hidden='true' />
              </button>
            </>
          ) : null}
        </div>
      );
    }

    async function copyLink(e) {
      const button = e.currentTarget;
      try {
        await navigator.clipboard.writeText(`${location.origin}/faqs/${id}`);
        button.lastChild.textContent = 'Copied';
      } catch {
        button.lastChild.textContent = 'Copy failed';
      }
      setTimeout(() => {
        button.lastChild.textContent = 'Copy link';
      }, 1500);
    }
  }

  async function FAQForm() {
    const editable = categories.filter((category) => !category.builtin);
    const method = isUpdate ? 'put' : 'post';
    const q = Ref();
    const answer = <textarea name='a' required aria-label='Answer in Markdown' placeholder='Write your answer in Markdown…' value={a || ''} />;
    const preview = <div className='faq-answer faq-preview' role='tabpanel' id='faq-preview' aria-labelledby='faq-tab-preview' hidden />;
    handleAnchorLinks(preview);
    // Keep the textarea in the form when previewing so its value is submitted.
    const tabs = await Tabs({
      variant: 'underline',
      className: 'faq-editor-tabs',
      tabs: [
        { id: 'edit', label: 'Edit' },
        { id: 'preview', label: 'Preview' },
      ],
      onChange: showPanel,
    });
    const edit = (
      <div role='tabpanel' id='faq-edit' aria-labelledby='faq-tab-edit'>
        {answer}
      </div>
    );
    for (const tab of tabs.querySelectorAll('[role=tab]')) {
      tab.id = `faq-tab-${tab.dataset.tab}`;
      tab.setAttribute('aria-controls', `faq-${tab.dataset.tab}`);
      tab.tabIndex = tab.dataset.tab === 'edit' ? 0 : -1;
      tab.onkeydown = (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        let next = tab.dataset.tab === 'edit' ? 'preview' : 'edit';
        if (event.key === 'Home') next = 'edit';
        if (event.key === 'End') next = 'preview';
        const target = tabs.querySelector(`[data-tab=${next}]`);
        target.click();
        target.focus();
      };
    }
    answer.oninvalid = () => tabs.querySelector('[data-tab=edit]').click();

    return (
      <details className='admin-form' open={isUpdate}>
        <summary>{isUpdate ? 'Edit FAQ' : 'Add FAQ'}</summary>
        <AjaxForm ref={form} onerror={onerror} onloadend={onloadend} action='/api/faqs' method={method}>
          {isUpdate ? <input name='old_q' type='hidden' value={oldQ || ''} /> : null}
          <div className='faq-options'>
            <div className='faq-field'>
              <Input
                type='select'
                name='category'
                label='Category'
                options={editable.map((cat) => ({ value: cat.id, label: cat.name }))}
                value={editable.some((cat) => cat.id === oldCategory) ? oldCategory : editable[0]?.id}
              />
            </div>
            <fieldset className='faq-platform-field'>
              <legend>Platform</legend>
              <div className='faq-platform-toggle'>
                {Object.entries(platformLabels).map(([value, label]) => (
                  <label>
                    <input type='radio' name='platform' value={value} checked={value === oldPlatform} />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
          <Input inputRef={q} name='q' required={true} label='Question' placeholder='What would you like to explain?' value={oldQ || ''} />
          <div className='faq-answer-label'>
            Answer <span>Markdown supported</span>
          </div>
          <div className='faq-editor'>
            {tabs}
            {edit}
            {preview}
          </div>
          <div className='faq-form-actions'>
            {isUpdate ? (
              <button className='faq-cancel' type='button' onclick={() => Router.reload()}>
                Cancel
              </button>
            ) : null}
            <button type='submit'>{isUpdate ? 'Save changes' : 'Add FAQ'}</button>
          </div>
        </AjaxForm>
      </details>
    );

    function showPanel(id) {
      const isPreview = id === 'preview';
      if (isPreview)
        preview.innerHTML = answer.value.trim() ? renderAnswer(answer.value) : '<p class="faq-preview-empty">Nothing to preview yet.</p>';
      edit.hidden = isPreview;
      preview.hidden = !isPreview;
      for (const tab of tabs.querySelectorAll('[role=tab]')) tab.tabIndex = tab.dataset.tab === id ? 0 : -1;
    }

    function onerror(err) {
      alert('Error', err.message);
    }

    function onloadend() {
      if (method === 'put') {
        const url = `/faqs/${hashString(q.value)}`;
        if (window.location.pathname !== url) Router.loadUrl(url);
        else Router.reload();
        alert('Success', 'FAQ updated successfully');
      } else {
        Router.reload();
        alert('Success', 'FAQ added successfully');
      }
    }
  }

  function editFaq(q, ans, categoryId, platform) {
    Router.reload({ mode: 'update', oldQ: q, a: ans, oldCategory: categoryId, oldPlatform: platform });
  }

  async function deleteFaq(q) {
    try {
      const confirmation = await confirm('Warning', `Delete FAQ "${q.substring(0, 60)}..."?`);
      if (!confirmation) return;
      const faqRes = await fetch(`/api/faqs?q=${encodeURIComponent(q)}`, { method: 'delete' });
      if (!faqRes.ok) {
        const err = await faqRes.json();
        throw new Error(err.error || 'Delete failed');
      }
      Router.reload();
    } catch (error) {
      alert('Error', error.message);
    }
  }
}

function whenIdle(callback) {
  if (window.requestIdleCallback) window.requestIdleCallback(callback, { timeout: 2000 });
  else setTimeout(callback, 50);
}

/** FAQ answers keep GitHub-style links for plain URLs. */
function renderAnswer(answer) {
  return renderMarkdown(answer || '', { linkBareUrls: true });
}
