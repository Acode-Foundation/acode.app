import './modes.scss';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Button, Disclosure, IconButton, Panel, Toolbar } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { emptyState } from 'components/ui/empty';
import masonry from 'components/ui/masonry';
import { BOARDS } from 'components/ui/skeleton';
import { buildRegex, matches, parseExtensions, readExtensions } from './extensions';
import pluginSearch from './pluginSearch';

const SHOWN_EXTENSIONS = 14;
const PUBLISHED = 1;

export default function Modes({ signal }) {
  let modes = [];
  let saved = '[]';
  let loaded = false;
  let saves = 0;
  let tested = '';
  /** Name and status by plugin id. Plugins that no longer exist are missing. */
  const plugins = new Map();
  const cards = createBoard({ signal, skeleton: BOARDS.modes });
  const list = <div className='mode-list' />;
  masonry(list, signal, { panelMin: 380, panelMax: 3, justify: false });
  const status = <span className='mode-status' role='status' />;
  const saveButton = <Button variant='primary' label='Save changes' onclick={save} />;
  const addButton = <Button variant='primary' icon='add' label='Add mode' disabled={true} onclick={add} />;
  const saveBar = (
    <div className='mode-save-bar' hidden={true}>
      {status}
      <Button variant='quiet' label='Discard' onclick={discard} />
      {saveButton}
    </div>
  );
  const empty = emptyState({
    icon: 'code-fork',
    title: 'No modes yet',
    text: 'Add a mode to recommend plugins to people who open files with a matching extension.',
  });
  const testResult = <small className='mode-test-result' role='status' />;
  const root = (
    <div className='modes'>
      {cards.root}
      <Toolbar className='mode-toolbar'>
        <div>
          <Input type='search' label='Test a file extension' placeholder='e.g. svelte' autocomplete='off' oninput={onTest} />
          {testResult}
        </div>
        {addButton}
      </Toolbar>
      {list}
      {empty}
      {saveBar}
    </div>
  );
  empty.hidden = true;

  // Refreshing would throw away what was not saved.
  const refresh = createRefreshButton({ label: 'Refresh modes', onRefresh: load, signal, canRefresh: () => !isChanged() });
  root.refreshButton = refresh.button;
  root.help = [
    'When someone opens a file that Acode has no language support for, the app suggests the plugins of every mode that matches its extension.',
    'Write extensions without the dot. A mode can also be edited as a regular expression, for anything that is not a plain list.',
  ];
  window.addEventListener(
    'beforeunload',
    (event) => {
      if (isChanged()) event.preventDefault();
    },
    { signal },
  );
  refresh.run(false);
  return root;

  async function load() {
    const before = saves;
    try {
      const responses = await Promise.all(['/api/admin/modes', '/api/admin/insights/modes'].map((url) => fetch(url, { signal })));
      if (responses.some(({ ok }) => !ok)) throw new Error('Failed to load modes. Refresh to try again.');
      const [rows, insights] = await Promise.all(responses.map((res) => res.json()));
      if (signal.aborted) return false;
      for (const plugin of insights.plugins) plugins.set(plugin.id, plugin);
      const latest = rows.map(({ regex, mode, pluginIds }) => ({ regex: regex || mode || '', pluginIds: pluginIds || [] }));
      // Read before the last save, so it is outdated.
      if (before !== saves) return load();
      setSaved(latest, isChanged());
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load modes', error);
      if (!loaded) cards.showError('Failed to load modes. Refresh to try again.');
      return false;
    }
  }

  /**
   * @param {object[]} rows The modes on the server
   * @param {boolean} [edited] Those on screen were changed in the meantime, so they stay as changes that are not saved yet
   */
  function setSaved(rows, edited = false) {
    saved = JSON.stringify(rows);
    loaded = true;
    addButton.disabled = false;
    if (edited || JSON.stringify(modes) === saved) {
      // Leaves alone what is being typed.
      for (const card of list.children) card.renderPlugins();
    } else {
      modes = rows;
      list.replaceChildren(...modes.map(createMode));
    }
    onChange();
  }

  function isChanged() {
    return loaded && JSON.stringify(modes) !== saved;
  }

  /** Everything that depends on all modes. The cards of the modes update themselves. */
  function onChange() {
    const changed = isChanged();
    saveBar.hidden = !changed;
    if (changed) status.textContent = 'Not saved yet';
    refresh.updateDisabled();
    empty.hidden = !loaded || modes.length > 0;
    const ids = new Set(modes.flatMap(({ pluginIds }) => pluginIds));
    const broken = [...ids].filter((id) => plugins.get(id)?.status !== PUBLISHED);
    const extensions = new Set(modes.flatMap(({ regex }) => parseExtensions(regex) || []));
    cards.update([
      { id: 'modes', node: <Card title='Modes' value={modes.length} icon='code-fork' /> },
      { id: 'extensions', node: <Card title='Extensions' value={extensions.size} icon='flag' /> },
      { id: 'plugins', node: <Card title='Plugins' value={ids.size} icon='extension' /> },
      {
        id: 'broken',
        node: <Card title='Not in the store' value={broken.length} icon='warning' note={broken.length ? 'Marked below' : 'All are published'} />,
      },
    ]);
    showTest();
  }

  function createMode(mode) {
    const title = <span className='mode-title'>New mode</span>;
    const extensions = <ul className='chips' />;
    const pluginList = <ul className='chips mode-plugins' />;
    const regexInput = (
      <Input
        type='text'
        name='mode-regex'
        label='Regular expression'
        placeholder='e.g. ^(csv|tsv)$'
        value={mode.regex}
        autocomplete='off'
        oninput={(e) => {
          mode.regex = e.target.value.trim();
          renderExtensions();
          onChange();
        }}
      />
    );
    const extensionInput = (
      <Input
        type='text'
        name='mode-extension'
        label='Add extensions'
        placeholder='e.g. csv, tsv'
        autocomplete='off'
        onkeydown={(e) => {
          if (e.key !== 'Enter' && e.key !== ',') return;
          e.preventDefault();
          addExtensions(e.target);
        }}
        onchange={(e) => addExtensions(e.target)}
      />
    );
    const pluginInput = <Input type='search' name='mode-plugin' label='Add a plugin' placeholder='Search by name or ID' autocomplete='off' />;
    pluginSearch(pluginInput.querySelector('input'), {
      signal,
      onPick: ({ id, name }) => {
        // The search leaves out deleted plugins only, so ask for the status when the modes are saved.
        if (!plugins.has(id)) plugins.set(id, { id, name, status: PUBLISHED });
        if (!mode.pluginIds.includes(id)) mode.pluginIds.push(id);
        renderPlugins();
        onChange();
      },
    });
    const details = (
      <Disclosure className='mode-regex' summary='Edit as a regular expression'>
        {regexInput}
      </Disclosure>
    );
    let showAll = false;
    const card = (
      <Panel
        tagName='article'
        className='mode-card'
        title={title}
        controls={<IconButton icon='delete' className='delete' label='Remove mode' onclick={remove} />}
      >
        {extensions}
        {extensionInput}
        <h4>Recommended plugins</h4>
        {pluginList}
        {pluginInput}
        {details}
      </Panel>
    );
    card.mode = mode;
    card.renderPlugins = renderPlugins;
    card.focusInput = () => extensionInput.querySelector('input').focus();
    renderExtensions();
    renderPlugins();
    return card;

    function renderExtensions() {
      const names = mode.regex ? parseExtensions(mode.regex) : [];
      extensionInput.hidden = !names;
      extensions.hidden = !names?.length;
      if (!names) details.open = true;
      title.textContent = describe(names, mode.regex);
      if (!names) return;
      const shown = showAll ? names : names.slice(0, SHOWN_EXTENSIONS);
      extensions.replaceChildren(
        ...shown.map((name) => (
          <Chip
            text={name}
            label={`Remove ${name}`}
            onRemove={() => setExtensions((parseExtensions(mode.regex) || []).filter((extension) => extension !== name))}
          />
        )),
      );
      if (names.length > SHOWN_EXTENSIONS) {
        extensions.append(
          <li className='chip-more'>
            <Button
              variant='quiet'
              small={true}
              label={showAll ? 'Show fewer' : `${names.length - SHOWN_EXTENSIONS} more`}
              onclick={() => {
                showAll = !showAll;
                renderExtensions();
              }}
            />
          </li>,
        );
      }
    }

    function setExtensions(names) {
      mode.regex = buildRegex(names);
      regexInput.value = mode.regex;
      renderExtensions();
      onChange();
    }

    function addExtensions(input) {
      const added = readExtensions(input.value);
      input.value = '';
      if (added.length) setExtensions([...new Set([...(parseExtensions(mode.regex) || []), ...added])]);
    }

    function renderPlugins() {
      pluginList.replaceChildren(
        ...mode.pluginIds.map((id) => (
          <Chip
            text={plugins.get(id)?.name || id}
            image={`/plugin-icon/${encodeURIComponent(id)}`}
            warning={plugins.get(id)?.status === PUBLISHED ? '' : 'Not in the store'}
            title={id}
            label={`Remove ${plugins.get(id)?.name || id}`}
            onRemove={() => {
              mode.pluginIds = mode.pluginIds.filter((other) => other !== id);
              renderPlugins();
              onChange();
            }}
          />
        )),
      );
      if (!mode.pluginIds.length) pluginList.append(<li className='muted'>None yet</li>);
    }

    function remove() {
      modes = modes.filter((other) => other !== mode);
      card.remove();
      onChange();
    }
  }

  function add() {
    const mode = { regex: '', pluginIds: [] };
    modes.push(mode);
    const card = createMode(mode);
    list.append(card);
    onChange();
    card.scrollIntoView({ block: 'center' });
    card.focusInput();
  }

  function onTest(e) {
    // Like the app, which asks for the extension in lower case.
    tested = e.target.value.trim().toLowerCase().replace(/^.*\./, '');
    showTest();
  }

  /** Marks the modes that match the tested extension. */
  function showTest() {
    let count = 0;
    for (const card of list.children) {
      const found = Boolean(tested) && matches(card.mode?.regex, tested);
      card.classList.toggle('is-match', found);
      card.classList.toggle('is-other', Boolean(tested) && !found);
      if (found) count += 1;
    }
    if (!tested) testResult.textContent = 'Shows which modes match it';
    else testResult.textContent = count ? `${count} mode${count === 1 ? ' matches' : 's match'}` : 'No mode matches';
  }

  async function discard() {
    if (!(await confirm('Discard changes', 'Go back to the saved modes?', { okLabel: 'Discard' }))) return;
    setSaved(JSON.parse(saved));
  }

  async function save() {
    if (modes.some(({ regex }) => !regex)) {
      alert('ERROR', 'Every mode needs at least one extension');
      return;
    }
    saveButton.disabled = true;
    status.textContent = 'Saving…';
    const sent = JSON.stringify(modes);
    try {
      const res = await fetch('/api/admin/modes', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: `{"modes":${sent}}`,
      });
      const json = await res.json();
      if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
      saves += 1;
      setSaved(json.modes, JSON.stringify(modes) !== sent);
      // The names and status of newly added plugins.
      refresh.run();
    } catch (error) {
      status.textContent = 'Not saved yet';
      alert('ERROR', error.message || 'Failed to save modes');
    } finally {
      saveButton.disabled = false;
    }
  }
}

function describe(names, regex) {
  if (!names) return regex;
  if (!names.length) return 'New mode';
  const rest = names.length - 3;
  return `${names.slice(0, 3).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

function Chip({ text, image, warning, title, label, onRemove }) {
  return (
    <li className={warning ? 'chip-warning' : ''} title={title || text}>
      {image && <img src={image} alt='' width='18' height='18' loading='lazy' />}
      <span>{text}</span>
      {warning && <small>{warning}</small>}
      <button type='button' className='icon clear' aria-label={label} onclick={onRemove} />
    </li>
  );
}
