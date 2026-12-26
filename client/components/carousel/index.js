import './style.scss';
import { isMotionOff, measureAnimation, reducedMotion } from 'lib/efficiency';

const GAP = 10;
/** Size of an item relative to its neighbour nearer the center */
const SHRINK = 0.74;
const FADE = 0.2;
/** Shortest time between two wheel steps, in ms */
const WHEEL_INTERVAL = 120;
/** A spring that passes its target slightly before settling */
const STIFFNESS = 220;
const DAMPING = 20;
/** Enough to stop at the target without passing it */
const REDUCED_MOTION_DAMPING = 30;
/** Longest time the spring moves in one frame, in seconds */
const MAX_STEP = 0.032;

/**
 * A swipeable row that enlarges the item in the middle and selects it.
 * @param {object} props
 * @param {HTMLElement[]} props.items
 * @param {number} props.size Width of an item in the middle, in px
 * @param {number} props.selected Index of the item to start on
 * @param {(index: number) => void} [props.onSelect]
 */
export default function Carousel({ items, size, selected, onSelect }) {
  let lastWheelStep = 0;
  let target = selected;
  let frame = 0;
  const row = (
    <div className='carousel' tabIndex='-1' onscroll={arrange} onwheel={handleWheel} onpointerdown={stopGlide}>
      {items.map((item, index) => (
        <div className='carousel-slot' onclick={() => scrollToItem(index)}>
          {item}
        </div>
      ))}
    </div>
  );

  // JSX styles cannot set custom properties.
  row.style.setProperty('--size', `${size}px`);
  select(selected);

  // The row can only scroll once it is laid out. Resizing can also move it.
  const observer = new ResizeObserver(() => {
    if (!row.isConnected) {
      observer.disconnect();
      return;
    }
    row.scrollLeft = selected * size;
    arrange();
  });
  observer.observe(row);

  return row;

  function scrollToItem(index) {
    target = index;
    if (isMotionOff()) {
      stopGlide();
      row.scrollLeft = target * size;
      return;
    }
    measureAnimation(500);
    if (!frame) glide();
  }

  /** Springs toward the target, which can change on the way. */
  function glide() {
    let position = row.scrollLeft;
    let velocity = 0;
    const damping = reducedMotion() ? REDUCED_MOTION_DAMPING : DAMPING;
    let last = performance.now();
    // Snapping would pull every frame back to an item.
    row.style.scrollSnapType = 'none';
    frame = requestAnimationFrame(step);

    function step(now) {
      const seconds = Math.min(Math.max(now - last, 0) / 1000, MAX_STEP);
      const remaining = target * size - position;
      last = now;
      if (Math.abs(remaining) < 0.5 && Math.abs(velocity) < 10) {
        row.scrollLeft = target * size;
        stopGlide();
        return;
      }
      velocity += (remaining * STIFFNESS - velocity * damping) * seconds;
      position += velocity * seconds;
      row.scrollLeft = position;
      frame = requestAnimationFrame(step);
    }
  }

  function stopGlide() {
    cancelAnimationFrame(frame);
    frame = 0;
    row.style.scrollSnapType = '';
  }

  /** Lets a mouse wheel, which only scrolls vertically, step through the items. */
  function handleWheel(event) {
    // Trackpads already scroll sideways, and Ctrl with the wheel zooms.
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) {
      stopGlide();
      return;
    }
    const next = (frame ? target : selected) + Math.sign(event.deltaY);
    // Past either end, scroll the page.
    if (!items[next]) return;
    event.preventDefault();
    if (event.timeStamp - lastWheelStep < WHEEL_INTERVAL) return;
    lastWheelStep = event.timeStamp;
    scrollToItem(next);
  }

  function arrange() {
    const position = row.scrollLeft / size;
    for (const [index, item] of items.entries()) {
      const offset = index - position;
      const distance = Math.abs(offset);
      const scale = SHRINK ** distance;
      // Pull items inward as they shrink, so the gaps between them stay even.
      const x = GAP * distance + (size * (1 - scale)) / -Math.log(SHRINK);
      const shift = Math.sign(offset) * (x - distance * size);
      item.style.transform = `translateX(${shift}px) scale(${scale})`;
      item.style.opacity = Math.max(0, 1 - distance * FADE);
    }

    // Elastic scrolling can go past either end.
    const nearest = Math.min(Math.max(Math.round(position), 0), items.length - 1);
    if (nearest !== selected) select(nearest);
  }

  function select(index) {
    selected = index;
    for (const [itemIndex, item] of items.entries()) item.classList.toggle('selected', itemIndex === index);
    onSelect?.(index);
  }
}
