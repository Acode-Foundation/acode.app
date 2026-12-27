import AjaxForm from 'components/ajaxForm';
import alert from 'components/dialogs/alert';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import { getLoggedInUser, loadingEnd, loadingStart } from 'lib/helpers';
import Router from 'lib/Router';
import './style.scss';

export default async function UpdatePluginEditor({ id }) {
  const user = await getLoggedInUser();

  if (!user) {
    Router.loadUrl(`/login?redirect=/update-plugin-editor/${id}`);
    return null;
  }

  const plugin = await fetch(`/api/plugin/${id}`).then((res) => res.json());

  if (plugin.error) {
    return (
      <section id='update-plugin-editor'>
        <div className='error-container'>
          <div className='page-head'>
            <h1>Something went wrong</h1>
            <p>{plugin.error}</p>
          </div>
          <a href='/' data-google-vignette='false'>
            Go Home
          </a>
        </div>
      </section>
    );
  }

  // Check ownership
  if (plugin.user_id !== user.id && !user.isAdmin) {
    return (
      <section id='update-plugin-editor'>
        <div className='error-container'>
          <div className='page-head'>
            <h1>Access denied</h1>
            <p>You don't have permission to update this plugin.</p>
          </div>
          <a href={`/plugin/${id}`}>Back to Plugin</a>
        </div>
      </section>
    );
  }

  const errorText = Reactive('');
  const successText = Reactive('');
  const buttonText = Reactive('Update');
  const submitButton = Ref();

  let currentEditorText = 'Unknown';
  switch (plugin.supported_editor) {
    case 'cm':
      currentEditorText = 'CodeMirror (Recommended)';
      break;
    case 'all':
      currentEditorText = 'Both CodeMirror & Ace';
      break;
    case 'ace':
      currentEditorText = 'Ace Editor (Legacy)';
      break;
    default:
      currentEditorText = 'Not Set';
      break;
  }

  return (
    <section id='update-plugin-editor'>
      <div className='page-head'>
        <h1>Update editor support</h1>
        <p>Choose which editors your plugin works with.</p>
      </div>

      <div className='plugin-info'>
        <div className='plugin-header'>
          <img src={plugin.icon} alt={plugin.name} className='plugin-icon' />
          <div className='plugin-details'>
            <h2>{plugin.name}</h2>
            <p className='plugin-id'>{plugin.id}</p>
            <p className='current-support'>
              Current Support: <strong>{currentEditorText}</strong>
            </p>
          </div>
        </div>
      </div>

      <div className='info-banner'>
        <div className='icon-wrapper'>
          <span className='icon info' />
          <span>Important Information</span>
        </div>
        <p>
          <strong>Ace Editor is no longer accepted for new plugins.</strong> All new plugins must support CodeMirror.
        </p>
        <p>Please update your plugin to support CodeMirror for the best experience and future compatibility.</p>
      </div>

      <AjaxForm
        action={`/api/plugin/${id}/supported-editor`}
        method='PATCH'
        onloadend={onloadend}
        onerror={onerror}
        loading={(form) => loadingStart(form, errorText, successText, buttonText)}
        loadingEnd={(form) => loadingEnd(form, buttonText, 'Update')}
      >
        <div className='editor-options'>
          <h3>Select Editor Support</h3>

          <label className='radio-option recommended'>
            <input type='radio' name='supported_editor' value='cm' defaultChecked={plugin.supported_editor === 'cm'} />
            <div className='option-content'>
              <div className='option-header'>
                <strong>CodeMirror</strong>
                <span className='badge recommended'>Recommended</span>
              </div>
              <p className='option-description'>
                Modern code editor with better performance and features. This is the recommended choice for all new and updated plugins.
              </p>
            </div>
          </label>

          <label className='radio-option'>
            <input type='radio' name='supported_editor' value='all' defaultChecked={plugin.supported_editor === 'all'} />
            <div className='option-content'>
              <div className='option-header'>
                <strong>Both CodeMirror &amp; Ace</strong>
                <span className='badge'>Universal</span>
              </div>
              <p className='option-description'>Support both editors for maximum compatibility with existing Ace users.</p>
            </div>
          </label>
        </div>

        <span className='error'>{errorText}</span>
        <span className='success'>{successText}</span>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            marginBottom: '16px',
            gap: '8px',
          }}
        >
          <input type='checkbox' name='agree_tested' id='tested_agreement' required={true} />
          <label htmlFor='tested_agreement' className='agreement'>
            I have tested my plugin with the selected editor(s) and confirm that it works correctly.
          </label>
        </div>

        <button ref={submitButton} type='submit'>
          <span className='icon save' />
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

    errorText.value = '';
    successText.value = 'Editor support updated successfully!';

    setTimeout(() => {
      alert('Success', 'Editor support has been updated. Your plugin is now configured for the selected editor(s).', null, true);
      Router.loadUrl(`/plugin/${id}`);
    }, 1500);
  }

  function onerror(error) {
    errorText.value = error;
  }
}
