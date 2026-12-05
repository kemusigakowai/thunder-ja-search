import { runUiOperation } from '../shared/dom';
import { RuntimeClient } from '../shared/runtime-client';
import { SearchPageController } from './search-page-controller';

function createSearchWorker(): Worker {
  const worker = new Worker(messenger.runtime.getURL('search-worker.js'));
  const connect = async () => {
    const background = await messenger.runtime.getBackgroundPage?.();
    if (!background) return;
    const ports = new MessageChannel();
    background.postMessage({ type: 'sqlite.connect' }, location.origin, [ports.port1]);
    worker.postMessage({ type: 'sqlite.connect' }, [ports.port2]);
  };
  worker.addEventListener('message', ({ data }) => {
    if (data?.type === 'sqlite.reconnect') void connect().catch(() => undefined);
  });
  return worker;
}
const controller = new SearchPageController(document, new RuntimeClient(), createSearchWorker);
// A new folder shortcut can navigate an already open search tab within this document.
window.addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('folder')) location.reload();
});
window.addEventListener('pagehide', () => controller.dispose(), { once: true });
runUiOperation(controller.mount(), (error) => controller.showError(error));
