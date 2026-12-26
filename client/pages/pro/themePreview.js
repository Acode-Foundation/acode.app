import Carousel from 'components/carousel';
import { measureAnimation, reducedMotion } from 'lib/efficiency';

const MOCK_COLORS = ['header', 'headerText', 'body', 'text', 'active', 'button', 'buttonText'];

/**
 * @param {object} props
 * @param {Array<Record<string, string>>} props.themes Name and colors of each app theme
 */
export default function ThemePreview({ themes }) {
  const stage = <div className='mock-stage' aria-hidden='true' />;
  const tiles = themes.map((theme) => <ThemeTile theme={theme} />);

  return (
    <div className='theme-previews'>
      {stage}
      <Carousel items={tiles} size={64} selected={Math.floor(themes.length / 2)} onSelect={select} />
    </div>
  );

  function select(index) {
    showTheme(stage, themes[index]);
    for (const [tileIndex, tile] of tiles.entries()) tile.setAttribute('aria-pressed', String(tileIndex === index));
  }
}

/** Spreads the theme over the one shown before, from the tile in the middle. */
function showTheme(stage, theme) {
  const screen = <MockScreen />;
  paint(screen, theme);

  if (!stage.childElementCount || reducedMotion()) {
    stage.replaceChildren(screen);
    return;
  }

  stage.append(screen);
  const sweep = screen.animate([{ clipPath: 'circle(0% at 50% 100%)' }, { clipPath: 'circle(120% at 50% 100%)' }], {
    duration: 450,
    easing: 'ease-out',
  });
  measureAnimation(450);
  sweep.onfinish = () => {
    while (screen.previousSibling) screen.previousSibling.remove();
  };
}

function paint(element, theme) {
  for (const color of MOCK_COLORS) element.style.setProperty(`--mock-${color}`, theme[color]);
}

/** The colors of the theme, split diagonally */
function ThemeTile({ theme }) {
  const tile = (
    <button type='button' className='theme-tile' aria-label={theme.name} title={theme.name}>
      <span className='tile-colors' />
    </button>
  );
  paint(tile, theme);
  return tile;
}

/** The app's settings, which are colored by the app theme. The code is not. */
function MockScreen() {
  return (
    <div className='mock-screen'>
      <div className='mock-header'>
        <span className='icon chevron_left' />
        <span className='mock-title'>App Settings</span>
        <span className='icon search' />
      </div>
      <div className='mock-label'>Interface</div>
      <div className='mock-row'>
        <span className='mock-text'>Fullscreen</span>
        <span className='mock-switch on' />
      </div>
      <div className='mock-row'>
        <span className='mock-text'>Vibrate on tap</span>
        <span className='mock-switch' />
      </div>
    </div>
  );
}
