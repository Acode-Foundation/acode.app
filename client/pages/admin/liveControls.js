import { Button } from 'components/ui';

/**
 * Says how often a tab is updated, with a button to pause that.
 * @param {object} props
 * @param {() => void} props.onResume
 * @returns {HTMLElement & { paused: boolean, describe: (text: string) => void }}
 */
export default function LiveControls({ onResume }) {
  let text = '';
  const status = <span className='live-status' role='status' />;
  const pause = <Button label='Pause' small={true} onclick={toggle} />;
  const root = (
    <div className='live-controls'>
      {status}
      {pause}
    </div>
  );
  root.paused = false;
  root.describe = (next) => {
    text = next;
    render();
  };
  return root;

  function toggle() {
    root.paused = !root.paused;
    render();
    if (!root.paused) onResume();
  }

  function render() {
    pause.textContent = root.paused ? 'Resume' : 'Pause';
    status.dataset.paused = String(root.paused);
    status.textContent = root.paused ? 'Paused' : text;
  }
}
