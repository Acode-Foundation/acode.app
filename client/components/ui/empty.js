/** Takes the place of a list that has no items, so a section keeps its layout. */
export function emptyState({ icon, title, text, tagName = 'div' }) {
  const box = document.createElement(tagName);
  box.className = 'empty-state';
  const image = document.createElement('span');
  image.className = `icon ${icon}`;
  image.setAttribute('aria-hidden', 'true');
  const heading = document.createElement('strong');
  heading.textContent = title;
  const note = document.createElement('span');
  note.textContent = text;
  box.append(image, heading, note);
  return box;
}

/** Shows "No data yet" over a chart that has nothing but zeros. Its axes stay visible. */
export function markEmptyChart(canvas, { type, data }) {
  const container = canvas?.parentElement;
  if (!container) return;
  const hasData = data.datasets.some((dataset) => dataset.data.some((value) => Number(value) > 0));
  if (hasData) delete container.dataset.empty;
  else container.dataset.empty = type;
}
