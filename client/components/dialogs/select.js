import DialogBox from './dialogBox';

export default async function select(title, options) {
  return new Promise((resolve) => {
    const focused = document.activeElement;
    let settled = false;
    // Only once: a closed dialog is still told about every page that opens later.
    const settle = (option) => {
      if (settled) return;
      settled = true;
      focused?.focus?.({ preventScroll: true });
      resolve(option);
    };
    const onselect = (index, hide) => {
      hide(false);
      settle(options[index]);
    };
    const dialog = <DialogBox onhide={() => settle(null)} title={title} options={options} onselect={onselect} />;
    dialog.addEventListener('keydown', ({ key }) => key === 'Escape' && dialog.hide());
    document.body.append(dialog);
    dialog.querySelector('.options button')?.focus({ preventScroll: true });
  });
}
