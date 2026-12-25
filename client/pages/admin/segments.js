/**
 * A row of choices of which one is selected.
 * @param {object} props
 * @param {string} props.label For screen readers
 * @param {[string, string][]} props.options Value and text of each choice
 * @param {string} props.value
 * @param {(value: string) => void} props.onChange Only called when the user picks another one
 * @returns {HTMLElement & { select: (value: string) => void }}
 */
export default function Segments({ label, options, value, onChange }) {
  const root = (
    <div className='segments' role='group' aria-label={label} onclick={onclick}>
      {options.map(([id, text]) => (
        <button type='button' data-value={id}>
          {text}
        </button>
      ))}
    </div>
  );
  root.select = select;
  select(value);
  return root;

  function onclick({ target }) {
    const button = target.closest('button');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    select(button.dataset.value);
    onChange(button.dataset.value);
  }

  function select(id) {
    for (const button of root.children) {
      const selected = button.dataset.value === id;
      button.setAttribute('aria-pressed', String(selected));
      // On a narrow screen not all choices fit.
      if (selected) root.scrollLeft = button.offsetLeft - root.offsetLeft - (root.clientWidth - button.offsetWidth) / 2;
    }
  }
}
