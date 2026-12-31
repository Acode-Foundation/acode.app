// @vitest-environment jsdom
import { setupZoom } from '../../client/components/ui/chartZoom';
import { clampView, groupDays, lastPoints, panView, periodFor, visiblePoints, zoomView } from '../../client/components/ui/zoom';

describe('the visible part of a chart', () => {
  it('starts with the last points', () => {
    expect(lastPoints(90, 30)).toEqual({ from: 60, to: 90 });
    expect(lastPoints(3, 30)).toEqual({ from: 0, to: 3 });
  });

  it('keeps the point under the pointer in place', () => {
    expect(zoomView({ from: 0, to: 100 }, 100, 0.5, 0.2)).toEqual({ from: 10, to: 60 });
    expect(zoomView({ from: 40, to: 60 }, 100, 2, 0.5)).toEqual({ from: 30, to: 70 });
  });

  it('never leaves the data or shows too few points', () => {
    expect(zoomView({ from: 90, to: 100 }, 100, 100, 0)).toEqual({ from: 0, to: 100 });
    expect(zoomView({ from: 0, to: 10 }, 100, 0.01, 0)).toEqual({ from: 0, to: 5 });
    expect(panView({ from: 10, to: 30 }, 100, -50)).toEqual({ from: 0, to: 20 });
    expect(clampView({ from: 95, to: 115 }, 100)).toEqual({ from: 80, to: 100 });
    expect(visiblePoints({ from: 97.6, to: 100 }, 100)).toEqual({ first: 95, last: 99 });
    expect(visiblePoints({ from: 0, to: 1 }, 1)).toEqual({ first: 0, last: 0 });
  });
});

describe('days in longer periods', () => {
  const growth = { start: '2026-01-01', before: 5, counts: new Array(365).fill(1) };

  it('picks the period from the number of days', () => {
    expect([30, 90, 800, 5000].map(periodFor)).toEqual(['day', 'week', 'month', 'year']);
  });

  it('counts complete periods and adds up the total', () => {
    // From Wednesday, 7 January: its week starts on Monday, the 5th.
    const { period, points, running } = groupDays(growth, { first: 6, last: 99 });
    expect(period).toBe('week');
    expect(points[0]).toEqual({ start: '2026-01-05', count: 7, total: 16 });
    // The last one too, although the view ends on a Friday.
    expect(points.at(-1)).toEqual({ start: '2026-04-06', count: 7, total: 107 });
    expect(running).toBe(false);
  });
});

describe('zooming with a mouse and keys', () => {
  let box;
  let zoom;
  let redraw;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('requestAnimationFrame', (callback) => callback());
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    box = document.createElement('div');
    const canvas = document.createElement('canvas');
    box.append(canvas);
    document.body.append(box);
    redraw = vi.fn();
    zoom = setupZoom(canvas, { label: 'Users', redraw, getChart: () => ({ chartArea: { left: 0, right: 100 } }) });
    zoom.update({ size: 100, initial: 20 });
  });

  afterEach(() => {
    box.remove();
    vi.unstubAllGlobals();
  });

  const wheel = (options) => {
    const event = new WheelEvent('wheel', { cancelable: true, ...options });
    box.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('leaves plain scrolling to the page and says how to zoom', () => {
    expect(wheel({ deltaY: 100 })).toBe(false);
    expect(redraw).not.toHaveBeenCalled();
    expect(box.querySelector('.chart-hint').textContent).toBe('Shift + scroll to zoom');
    expect(box.querySelector('.chart-hint').classList.contains('is-shown')).toBe(true);
  });

  it('zooms with Shift, also when the browser makes it a sideways scroll', () => {
    expect(wheel({ deltaX: 100, shiftKey: true, clientX: 100 })).toBe(true);
    const { from, to } = zoom.view();
    expect(to).toBe(100);
    expect(from).toBeLessThan(80);
    expect(box.querySelector('.chart-hint').hidden).toBe(true);
  });

  it('stays at the newest point when more arrive, and goes back to the first view', () => {
    box.dispatchEvent(new KeyboardEvent('keydown', { key: '+' }));
    expect(zoom.view()).toEqual({ from: 84, to: 100 });
    zoom.update({ size: 101, initial: 20 });
    expect(zoom.view()).toEqual({ from: 85, to: 101 });
    box.dispatchEvent(new MouseEvent('dblclick'));
    expect(zoom.view()).toEqual({ from: 81, to: 101 });
  });

  const pointer = (type, options, target = box) =>
    target.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, ...options }), { pointerId: 1 }));

  it('moves the chart with a finger, also after the canvas lost it to the box', () => {
    const canvas = box.querySelector('canvas');
    pointer('pointerdown', { clientX: 50, buttons: 1 }, canvas);
    pointer('pointermove', { clientX: 70, buttons: 1 }, canvas);
    pointer('lostpointercapture', {}, canvas);
    pointer('pointermove', { clientX: 100, buttons: 1 });
    expect(zoom.view()).toEqual({ from: 70, to: 90 });
    pointer('pointerup', {});
    pointer('pointermove', { clientX: 0, buttons: 1 });
    expect(zoom.view()).toEqual({ from: 70, to: 90 });
  });

  it('gives up the point below a finger that moved the chart, and the chosen one on reset, but not one that was tapped', () => {
    const canvas = box.querySelector('canvas');
    const left = vi.fn();
    canvas.addEventListener('mouseout', left);
    const lift = () => box.dispatchEvent(Object.assign(new Event('touchend'), { touches: [] }));
    pointer('pointerdown', { clientX: 50, buttons: 1 });
    pointer('pointerup', {});
    lift();
    expect(left).not.toHaveBeenCalled();
    pointer('pointerdown', { clientX: 50, buttons: 1 });
    pointer('pointermove', { clientX: 90, buttons: 1 });
    pointer('pointerup', {});
    lift();
    expect(left).toHaveBeenCalledOnce();
    box.querySelector('.chart-reset').click();
    expect(left).toHaveBeenCalledTimes(2);
    expect(zoom.view()).toEqual({ from: 80, to: 100 });
  });

  it('ends a drag whose button was released somewhere else', () => {
    pointer('pointerdown', { clientX: 50, buttons: 1 });
    pointer('pointermove', { clientX: 90, buttons: 0 });
    pointer('pointermove', { clientX: 90, buttons: 1 });
    expect(zoom.view()).toEqual({ from: 80, to: 100 });
  });

  it('shows all of another time range, and keeps the zoom while the range is the same', () => {
    zoom.update({ size: 100, source: 'live' });
    box.dispatchEvent(new KeyboardEvent('keydown', { key: '+' }));
    zoom.update({ size: 100, source: 'live' });
    expect(zoom.view()).toEqual({ from: 20, to: 100 });
    zoom.update({ size: 60, source: '7d' });
    expect(zoom.view()).toEqual({ from: 0, to: 60 });
    expect(box.classList.contains('is-zoomed')).toBe(false);
  });
});
