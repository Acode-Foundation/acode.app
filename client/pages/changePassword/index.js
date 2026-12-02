import './style.scss';
import AjaxForm from 'components/ajaxForm';
import Input from 'components/input';
import SendOtp from 'components/sendOtp';
import Reactive from 'html-tag-js/reactive';
import Ref from 'html-tag-js/ref';
import background from 'lib/background';
import { getLoggedInUser, loadingEnd, loadingStart, withRedirect } from 'lib/helpers';
import Router from 'lib/Router';

export default async function changePassword({ mode, redirect }) {
  const errorText = Reactive('');
  const successText = Reactive('');
  const canvas = Ref();

  let title = 'Change password';
  let subtitle = 'Enter your current password, then choose a new one.';
  let email = '';

  const user = await getLoggedInUser();
  let action = '/api/password';
  if (mode === 'reset') {
    title = 'Reset password';
    subtitle = 'We’ll email you a code. Enter it with your new password.';
    action = '/api/password/reset';
  } else if (!user) {
    window.location.href = '/login';
    return null;
  }

  canvas.onref = () => background(canvas.el);

  return (
    <section id='change-password'>
      <canvas ref={canvas} id='background' />
      <AjaxForm
        className='glass user-form'
        method='PUT'
        action={action}
        onloadend={onloadend}
        onerror={onerror}
        loading={(form) => loadingStart(form, errorText, successText)}
        loadingEnd={(form) => loadingEnd(form, title)}
      >
        <div className='glass-layer-1' />
        <div className='glass-layer-2' />
        <div className='glass-layer-3' />
        <div className='card-head'>
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>
        {mode === 'reset' ? (
          <div>
            <fieldset>
              <Input
                onchange={(e) => {
                  email = e.target.value;
                }}
                type='email'
                name='email'
                label='Email'
                placeholder='e.g. john@gmail.com'
              />
              <Input
                style={{ width: '140px' }}
                type='text'
                inputmode='numeric'
                autocomplete='one-time-code'
                name='otp'
                label='Email code'
                placeholder='e.g. 1234'
              />
            </fieldset>
            <SendOtp type='reset' errorText={errorText} getEmail={() => email} />
          </div>
        ) : (
          <Input type='password' name='oldPassword' label='Current password' placeholder='Your current password' autocomplete='current-password' />
        )}
        <Input type='password' name='password' label='New password' placeholder='At least 6 characters' autocomplete='new-password' />
        <span className='error'>{errorText}</span>
        <span className='success'>{successText}</span>
        <button type='submit'>{title}</button>
        <div className='form-footer'>
          {mode === 'reset' || !user ? (
            <a href={withRedirect('/login', redirect)}>Back to sign in</a>
          ) : (
            <a href='/profile/edit'>Back to profile settings</a>
          )}
        </div>
      </AjaxForm>
    </section>
  );

  function onloadend(data) {
    if (data.error) {
      errorText.value = data.error;
      return;
    }

    errorText.value = '';
    successText.value = 'Password changed successfully.';
    setTimeout(() => {
      Router.loadUrl(withRedirect('/login', redirect));
    }, 3000);
  }

  function onerror(error) {
    errorText.value = error;
  }
}
