import { isMotionOff, measureAnimation, scrollBehavior } from 'lib/efficiency';
import { refract } from 'lib/glass';
import pageSignal from 'lib/pageSignal';

/** How long it flies, in milliseconds, whatever the refresh rate of the screen is. */
const DURATION = 320;
/** How much of the way is in the first part of the time. It still starts gently, or fast screens would show a jump. */
const EASE = 4;

/**
 * Tells what the page is about once its title is scrolled away: the picture and the title fly to a place below the menu
 * (above the bar on small screens), and back when the title returns. A card around both flies along and turns from clear
 * to solid on the way. It goes to the top of the page when it is clicked.
 * It also flies with reduced motion, like the menu sheet: the movement is short and shows where the card is from. Where
 * animations are off (lib/efficiency.js), such as on slow devices, it is at its place at once.
 * It moves copies, which cover the originals exactly at the start, so it looks as if there was only one of each.
 * @param {{ image: HTMLImageElement, title: HTMLElement }} props What the page shows at its top
 */
export default function Hero({ image, title }) {
  const surface = (
    <span className='side-hero-surface'>
      <span className='icon keyboard_arrow_down' aria-hidden='true' />
    </span>
  );
  const picture = <img className='side-hero-picture' src={image.getAttribute('src')} alt='' />;
  const name = <span className='side-hero-title'>{title.textContent}</span>;
  // As high as what covers the top of the page, which changes when the promotion is closed.
  const cover = <span className='side-hero-cover' aria-hidden='true' />;
  const root = (
    <button type='button' className='side-hero' title='Back to the top' aria-label={`${title.textContent}, back to the top`} onclick={toTop}>
      {cover}
      {surface}
      {picture}
      {name}
    </button>
  );
  // Without the observers it stays hidden, and so does nothing.
  if (typeof IntersectionObserver !== 'function' || typeof ResizeObserver !== 'function') return root;

  let state = { position: 0, speed: 0 };
  // Where and when it started or turned around.
  let from = state;
  let start = null;
  let last = 0;
  let target = 0;
  let request = 0;
  let known = false;
  let titleObserver;

  const coverObserver = new ResizeObserver(watchTitle);
  coverObserver.observe(cover);
  const menuObserver = new ResizeObserver(([{ target: menu }]) => root.style.setProperty('--menu-height', `${menu.offsetHeight}px`));
  pageSignal().addEventListener('abort', () => {
    coverObserver.disconnect();
    menuObserver.disconnect();
    titleObserver?.disconnect();
    cancelAnimationFrame(request);
  });
  refract(surface);
  return root;

  function watchTitle() {
    // The menu is drawn later than this card.
    const menu = root.parentElement?.querySelector('.tabs-nav');
    if (menu) menuObserver.observe(menu);
    titleObserver?.disconnect();
    titleObserver = new IntersectionObserver(titleMoved, { rootMargin: `-${cover.offsetHeight}px 0px 0px`, threshold: [0, 0.5] });
    titleObserver.observe(title);
  }

  function titleMoved(entries) {
    const before = target;
    const { intersectionRatio, isIntersecting, boundingClientRect, rootBounds } = entries.at(-1);
    // Between the two it stays as it is, so that it doesn't fly to and fro at the edge.
    if (!isIntersecting) target = rootBounds && boundingClientRect.top < rootBounds.top ? 1 : 0;
    else if (intersectionRatio >= 0.5) target = 0;
    if (!known) {
      // The page was opened further down, such as after a reload.
      known = true;
      state = { position: target, speed: 0 };
      draw();
      return;
    }
    if (target === before) return;
    if (isMotionOff()) {
      cancelAnimationFrame(request);
      request = 0;
      state = { position: target, speed: 0 };
      draw();
      return;
    }
    measureAnimation(DURATION);
    from = state;
    // The time starts with the first frame, so that nothing is skipped if the page is busy before it.
    start = request ? last : null;
    if (!request) request = requestAnimationFrame(step);
  }

  function step(now) {
    start ??= now;
    last = now;
    const share = (now - start) / DURATION;
    state = travel(from, target, share);
    draw();
    request = share < 1 ? requestAnimationFrame(step) : 0;
  }

  function draw() {
    const { position } = state;
    const away = position > 0;
    root.classList.toggle('is-shown', away);
    // Moves what else is at the bottom out of the way at the start, and not when it has arrived.
    root.classList.toggle('is-docked', target === 1);
    root.style.setProperty('--docked', position.toFixed(4));
    for (const original of [image, title]) original.classList.toggle('is-in-hero', away);

    if (position === 0 || position === 1) {
      for (const element of [surface, picture, name]) element.removeAttribute('style');
      return;
    }
    // Measured in every frame, because the page may scroll at the same time.
    const box = root.getBoundingClientRect();
    // They come from just below the title bar, even if the page was scrolled far at once.
    const lift = Math.max(cover.offsetHeight - image.getBoundingClientRect().bottom, 0) - box.top;
    const icon = fly(picture, image, image.offsetWidth / picture.offsetWidth, { box, lift });

    name.style.width = '';
    const [fromStyle, toStyle] = [getComputedStyle(title), getComputedStyle(name)];
    const scale = Number.parseFloat(fromStyle.fontSize) / Number.parseFloat(toStyle.fontSize);
    // As wide as the original on the first half of the way. A long name then gets its second line or is cut off while it
    // moves, and not where people look at it.
    const width = mix(Math.ceil(title.offsetWidth / scale) + 1, name.offsetWidth, Math.max(position * 2 - 1, 0));
    name.style.width = `${width}px`;
    // The lines may have another height, and the first ones have to match.
    const text = fly(name, title, scale, { box, lift, shift: (lineHeight(fromStyle) - lineHeight(toStyle) * scale) / 2 });

    // The card starts around the originals and always holds both copies.
    const space = picture.offsetLeft;
    const left = mix(icon.from.x - space, 0, position);
    const top = mix(Math.min(icon.from.y, text.from.y) - space, 0, position);
    const right = mix(text.from.x + title.offsetWidth + space, box.width, position);
    const bottom = mix(Math.max(icon.from.y + image.offsetHeight, text.from.y + title.offsetHeight) + space, box.height, position);
    surface.style.width = `${Math.max(right, text.x + width * text.scale + space) - left}px`;
    surface.style.height = `${bottom - top}px`;
    surface.style.transform = `translate(${left}px, ${top}px)`;
  }

  /**
   * Places a copy between the original, at 0, and its own place in the card, at 1.
   * @returns Where the original is and where the copy is now, seen from the card
   */
  function fly(copy, original, fullScale, { box, lift, shift = 0 }) {
    const rect = original.getBoundingClientRect();
    const from = { x: rect.left - box.left, y: rect.top + lift };
    const x = mix(from.x, copy.offsetLeft, state.position);
    const y = mix(from.y + shift, copy.offsetTop, state.position);
    const scale = mix(fullScale, 1, state.position);
    copy.style.transform = `translate(${x - copy.offsetLeft}px, ${y - copy.offsetTop}px) scale(${scale})`;
    return { from, x, scale };
  }

  function toTop() {
    // The whole page would move, so this does follow the setting.
    window.scrollTo({ top: 0, behavior: scrollBehavior() });
  }
}

/**
 * Where it is after a share of its time. Only the time counts and not the number of frames, so it looks equally fast on
 * every screen. It can turn around at any time and keeps its speed then.
 * @param {{ position: number, speed: number }} from Its state when it started or turned around
 * @param {0 | 1} target
 * @param {number} share From 0 to 1
 * @returns {{ position: number, speed: number }} The speed is the way in one `DURATION`
 */
export function travel({ position, speed }, target, share) {
  if (share >= 1) return { position: target, speed: 0 };
  const left = 1 - share;
  const distance = position - target;
  const pull = EASE * distance + speed;
  const curve = distance + pull * share;
  const next = target + left ** EASE * curve;
  // The speed of the other direction may carry it a little too far.
  if (next < 0 || next > 1) return { position: Math.min(Math.max(next, 0), 1), speed: 0 };
  return { position: next, speed: left ** (EASE - 1) * (pull * left - EASE * curve) };
}

function mix(from, to, share) {
  return from + (to - from) * share;
}

function lineHeight({ lineHeight: height, fontSize }) {
  return Number.parseFloat(height) || Number.parseFloat(fontSize) * 1.2;
}
