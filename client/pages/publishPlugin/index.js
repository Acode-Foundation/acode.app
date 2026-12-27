import AjaxForm from 'components/ajaxForm';
import alert from 'components/dialogs/alert';
import Input from 'components/input';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import JSZip from 'jszip';
import { capitalize, getLoggedInUser, hideLoading, loadingEnd, loadingStart, showLoading, withRedirect } from 'lib/helpers';
import Router from 'lib/Router';
import './style.scss';

export default async function PublishPlugin({ mode = 'publish', id }) {
  const user = await getLoggedInUser();

  if (!user) {
    // With the query, or an update would become the submission of a new plugin.
    Router.loadUrl(withRedirect('/login', `${location.pathname}${location.search}`));
    return null;
  }

  /** @type {object} */
  const plugin = id ? await fetch(`/api/plugin/${id}`).then((res) => res.json()) : null;
  const errorText = Reactive();
  const updateType = Reactive();
  const successText = Reactive();
  const pluginId = Reactive(plugin?.id);
  const pluginName = Reactive(plugin?.name);
  const license = Reactive(plugin?.license);
  const pluginVersion = Reactive(plugin?.version);
  const pluginPrice = Reactive(+plugin?.price ? `₹${plugin.price}` : 'Free');
  const keywords = Reactive(plugin?.keywords && json(plugin.keywords)?.join(', '));
  const contributors = Reactive(
    plugin?.contributors &&
      json(plugin.contributors)
        ?.map((contributor) => contributor.name)
        .join(', '),
  );
  const pluginAuthor = Reactive(plugin?.author || user.name);
  const minVersionCode = Reactive(plugin?.min_version_code);
  const buttonText = Reactive(capitalize(mode));

  const submitButton = Ref();
  const changelogsInput = Ref();
  const method = mode === 'publish' ? 'post' : 'put';
  const pluginIcon = <img style={{ height: '120px', width: '120px' }} src={plugin?.icon || '#'} alt='Plugin icon' />;

  let supportedEditorText = '?';

  switch (plugin?.supported_editor) {
    case 'ace':
      supportedEditorText = 'Ace';
      break;

    case 'cm':
      supportedEditorText = 'CodeMirror';
      break;

    case 'all':
      supportedEditorText = 'Both';
      break;

    default:
      break;
  }

  return (
    <section id='publish-plugin'>
      <div className='page-head'>
        <h1>{capitalize(mode)} plugin</h1>
        <p>{mode === 'publish' ? 'Upload the zip file of your plugin.' : 'Upload the zip file of the new version.'}</p>
      </div>

      {mode === 'update' && (
        <div className='update-banner'>
          <div className='icon-wrapper'>
            <span className='icon announcement' />
            <span>
              We've upgraded from Ace to CodeMirror!
              <span className='badge'>MANDATORY UPDATE</span>
            </span>
          </div>
          <p>
            Your plugin currently supports <strong>{supportedEditorText}</strong> editor(s). Please update your plugin to ensure compatibility with
            CodeMirror for the best experience.
          </p>
          <a href={`/update-plugin-editor/${pluginId.value}`}>Update Editor Support Now</a>
        </div>
      )}

      <AjaxForm
        action='/api/plugin'
        method={method}
        encoding='multipart/form-data'
        onloadend={onloadend}
        onerror={onerror}
        loading={(form) => loadingStart(form, errorText, successText, buttonText)}
        loadingEnd={(form) => loadingEnd(form, buttonText, capitalize(mode))}
      >
        <Input required={true} onchange={onFileChange} type='file' name='plugin' label='Select plugin or drop here.' />
        <Input
          inputRef={changelogsInput}
          value={plugin?.changelogs || ''}
          type='textarea'
          name='changelogs'
          label='Change logs'
          placeholder="What's new in this update."
        />
        <Input
          type='select'
          name='supported_editor'
          id='editor_type'
          label='Editor type'
          options={[
            { value: 'cm', label: 'CodeMirror' },
            { value: 'all', label: 'Both' },
            ...(plugin?.supported_editor === 'ace' ? [{ value: 'ace', label: 'Ace' }] : []),
          ]}
          value={plugin?.supported_editor || 'cm'}
        />
        <span className='error'>{errorText}</span>
        <span className='success'>{successText}</span>

        <table>
          <tbody>
            <tr>
              <th>ID</th>
              <td>{pluginId}</td>
            </tr>
            <tr>
              <th>Name</th>
              <td>{pluginName}</td>
            </tr>
            <tr>
              <th>Version</th>
              <td>
                {pluginVersion} {id && <small>{updateType}</small>}
              </td>
            </tr>
            <tr>
              <th>Author</th>
              <td>{pluginAuthor}</td>
            </tr>
            <tr>
              <th>License</th>
              <td>{license}</td>
            </tr>
            <tr>
              <th>Keywords</th>
              <td>{keywords}</td>
            </tr>
            <tr>
              <th>Contributors</th>
              <td>{contributors}</td>
            </tr>
            <tr>
              <th>Min Version Code</th>
              <td>{minVersionCode}</td>
            </tr>
            <tr>
              <th>Price</th>
              <td>{pluginPrice}</td>
            </tr>
            <tr>
              <th>Icon</th>
              <td>{pluginIcon}</td>
            </tr>
          </tbody>
        </table>

        <button ref={submitButton} type='submit'>
          <span className='icon publish' />
          {buttonText}
        </button>
      </AjaxForm>
    </section>
  );

  function onloadend(data) {
    if (data.error) {
      errorText.value = data.error;
      return;
    }

    let message = 'Plugin published successfully.';
    const warning = data.warning ? ` ${data.warning}` : '';

    if (data.review) {
      // With `reasons` the security scan held this update for a review. Otherwise the plugin itself isn't approved: it is new, pending or rejected.
      alert(data.reasons ? 'Submitted for review' : 'Not public yet', data.message + warning, null, true);
      Router.loadUrl(`/plugin/${pluginId.value}${data.reasons ? '/security' : ''}`);
      return;
    }

    if (id) {
      const updateType = getUpdateType(pluginVersion.value, plugin.version);
      message = `Plugin updated to ${pluginVersion.value} (${updateType}) successfully.`;
    }

    alert('Success', message + warning, null, true);
    Router.loadUrl(`/plugin/${pluginId.value}`);
  }

  function onerror(error) {
    errorText.value = error;
    submitButton.el.disabled = true;
    submitButton.el.ariaDisabled = true;
  }

  function onFileChange() {
    const [file] = this.files;

    if (!file) {
      errorText.value = '';
      successText.value = '';
      pluginId.value = '';
      pluginName.value = '';
      pluginVersion.value = '';
      pluginAuthor.value = '';
      pluginPrice.value = '';
      pluginIcon.src = '#';
      minVersionCode.value = '';
      submitButton.el.disabled = true;
      submitButton.el.ariaDisabled = true;
      return;
    }

    const reader = new FileReader();
    submitButton.el.disabled = false;
    submitButton.el.ariaDisabled = false;

    reader.onload = async () => {
      showLoading();
      try {
        // A new instance for each file: JSZip keeps the entries of files it loaded before
        const zip = await new JSZip().loadAsync(reader.result).catch(() => {
          throw new Error('This file is not a valid zip. Please select your plugin as a .zip file.');
        });
        const manifestFile = zip.file('plugin.json');
        if (!manifestFile) throw new Error('Missing plugin.json file in the zip.');
        const manifest = JSON.parse(await manifestFile.async('string'));
        const iconFileFromManifest = manifest?.icon || 'icon.png';
        const icon = await zip.file(iconFileFromManifest)?.async('base64');

        // The server stores ids in lower case.
        const manifestId = String(manifest.id).toLowerCase();
        if (id && plugin.id !== manifestId) {
          throw new Error('Plugin ID is not same as previous version.');
        }

        if (id && !isVersionGreater(manifest.version, plugin.version)) {
          submitButton.el.disabled = true;
          submitButton.el.ariaDisabled = true;
          throw new Error('Version should be greater than previous version.');
        }

        if (!icon) errorText.value = 'Unable to load plugin icon: no icon was provided or the default icon (icon.png) is missing.';

        // The file that plugin.json names comes first, as on the server. This text replaces the one that the server finds.
        const changelogsFile = [manifest.changelogs, 'changelogs.md', 'changelog.md'].map((name) => name && zip.file(name)).find(Boolean);
        const changelogs = await changelogsFile?.async('string');

        if (changelogs) {
          changelogsInput.el.value = changelogs;
        }

        if (manifest.contributors) {
          contributors.value = manifest.contributors.map((contributor) => contributor.name).join(', ');
        } else {
          contributors.value = '';
        }

        if (manifest.keywords) {
          keywords.value = manifest.keywords.join(', ');
        } else {
          keywords.value = '';
        }

        if (manifest.license) {
          license.value = manifest.license;
        } else {
          license.value = '';
        }

        if (manifest.author?.name) {
          pluginAuthor.value = manifest.author?.name;
        } else {
          pluginAuthor.value = user.name;
        }

        if (id) {
          updateType.value = `(${getUpdateType(manifest.version, plugin.version)} from ${plugin.version})`;
        }

        if (+manifest.price) {
          pluginPrice.value = `₹${manifest.price}`;
        } else if (manifest.price === undefined && +plugin?.price) {
          // Only `"price": 0` makes a paid plugin free, so that nobody does it by accident.
          pluginPrice.value = `₹${plugin.price} (unchanged)`;
        } else {
          pluginPrice.value = 'Free';
        }

        pluginId.value = manifestId;
        pluginName.value = manifest.name;
        pluginVersion.value = manifest.version;
        minVersionCode.value = manifest.minVersionCode ?? plugin?.min_version_code ?? -1;
        // Checking for icon before rendering
        if (!icon) {
          submitButton.el.disabled = true;
          submitButton.el.ariaDisabled = true;
          throw new Error('Unable to load plugin icon: no icon was provided or the default icon (icon.png) is missing.');
        }
        pluginIcon.src = `data:image/png;base64,${icon}`;

        errorText.value = '';
        submitButton.el.disabled = false;
      } catch (error) {
        console.error(error);
        errorText.value = error.message;
        submitButton.el.disabled = true;
        submitButton.el.ariaDisabled = true;
      }
      hideLoading();
    };

    reader.readAsArrayBuffer(file);
  }
}

/**
 * Check if version is greater
 * @param {string} newV
 * @param {string} oldV
 * @returns {boolean}
 */
function isVersionGreater(newV, oldV) {
  const [newMajor, newMinor, newPatch] = newV.split('.').map(Number);
  const [oldMajor, oldMinor, oldPatch] = oldV.split('.').map(Number);

  if (newMajor > oldMajor) {
    return true;
  }

  if (newMajor === oldMajor && newMinor > oldMinor) {
    return true;
  }

  if (newMajor === oldMajor && newMinor === oldMinor && newPatch > oldPatch) {
    return true;
  }

  return false;
}

/**
 * Get update type
 * @param {string} newV
 * @param {string} oldV
 * @returns {'major' | 'minor' | 'patch' | 'unknown'}
 */
function getUpdateType(newV, oldV) {
  const [newMajor, newMinor, newPatch] = newV.split('.').map(Number);
  const [oldMajor, oldMinor, oldPatch] = oldV.split('.').map(Number);

  if (newMajor > oldMajor) {
    return 'major';
  }

  if (newMajor === oldMajor && newMinor > oldMinor) {
    return 'minor';
  }

  if (newMajor === oldMajor && newMinor === oldMinor && newPatch > oldPatch) {
    return 'patch';
  }

  return null;
}

function json(string) {
  try {
    return JSON.parse(string);
  } catch (_error) {
    return null;
  }
}
