import Router from './Router';

/** A signal that is aborted when another page opens, to stop observers, requests and charts of this one. */
export default function pageSignal() {
  const lifecycle = new AbortController();
  const leave = () => {
    // Router.off removes by index, so it must never run twice.
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    Router.off('navigate', leave);
  };
  Router.on('navigate', leave);
  return lifecycle.signal;
}
