import './style.scss';
import Segments from 'components/ui/segments';
import { chooseTheme, getThemeChoice, onThemeChange } from 'lib/theme';

const OPTIONS = [
  ['system', 'Auto'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

/** Chooses the theme of the site. `Auto` follows the device. */
export default function ThemeSwitch() {
  const segments = Segments({ label: 'Theme', options: OPTIONS, value: getThemeChoice(), onChange: chooseTheme });
  // The user menu has one too, see `ThemeRow`.
  onThemeChange(() => segments.select(getThemeChoice()));
  return <div className='theme-switch ui'>{segments}</div>;
}

/** The same choice as a row of the user menu, with an icon for each. */
export function ThemeRow() {
  const buttons = OPTIONS.map(([id, label]) => (
    <button type='button' data-theme-choice={id} title={label} aria-label={label} onclick={() => chooseTheme(id)} />
  ));
  const show = () => {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.themeChoice === getThemeChoice()));
  };
  show();
  onThemeChange(show);
  return (
    <div className='theme-row' role='group' aria-label='Theme'>
      <span className='icon palette' aria-hidden='true' />
      <span aria-hidden='true'>Theme</span>
      <div className='theme-choices'>{buttons}</div>
    </div>
  );
}
