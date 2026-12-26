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
  // There is one in the footer and one in the user menu.
  onThemeChange(() => segments.select(getThemeChoice()));
  return <div className='theme-switch ui'>{segments}</div>;
}
