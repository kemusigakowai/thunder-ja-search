import { performIndexWork, type IndexWork } from './index-work';

self.addEventListener('message', (event: MessageEvent<IndexWork>) => {
  const work = event.data;
  void performIndexWork(work).then(
    (value) => self.postMessage({ ok: true, value }),
    (error: unknown) =>
      self.postMessage({
        ok: false,
        // Some platform builds expose pdf.js display APIs only to a window.
        useWindow:
          work.type === 'attachment' &&
          work.kind === 'pdf' &&
          (error instanceof TypeError ||
            error instanceof ReferenceError ||
            error instanceof DOMException ||
            (error instanceof Error && error.message === 'pdf_worker_unavailable')),
      }),
  );
});
