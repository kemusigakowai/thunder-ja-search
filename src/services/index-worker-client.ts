import type { StoredDocument } from '../domain/models';
import { NORMALIZATION_VERSION } from '../search/text-normalizer';
import { performIndexWork, type IndexResults, type IndexWork } from '../workers/index-work';

const IDLE_WORKER_TIMEOUT_MS = 60_000;
let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let unavailable = false;
let queue = Promise.resolve();

function resetWorker() {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  worker?.terminate();
  worker = undefined;
}

async function execute<T extends IndexWork>(
  work: T,
  signal?: AbortSignal,
): Promise<IndexResults[T['type']]> {
  signal?.throwIfAborted();
  if (!unavailable && typeof Worker !== 'undefined') {
    try {
      worker ??= new Worker(messenger.runtime.getURL('index-worker.js'), { type: 'module' });
    } catch {
      unavailable = true;
    }
  }
  const executor = worker;
  if (!executor) return performIndexWork(work, signal);
  clearTimeout(idleTimer);
  idleTimer = undefined;
  type Reply = { ok: true; value: IndexResults[T['type']] } | { ok: false; useWindow?: boolean };
  // Only one job uses the worker at a time. Cancelling it can interrupt synchronous XML and n-gram work.
  const reply = await new Promise<Reply>((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      executor.onmessage = null;
      executor.onerror = null;
      executor.onmessageerror = null;
    };
    const abort = () => {
      cleanup();
      resetWorker();
      reject(new Error('body_fetch_cancelled'));
    };
    const failed = () => {
      cleanup();
      resetWorker();
      unavailable = true;
      resolve({ ok: false, useWindow: true });
    };
    executor.onerror = failed;
    executor.onmessageerror = failed;
    executor.onmessage = (event: MessageEvent<Reply>) => {
      cleanup();
      // Release the dictionary and parser state after the last job in a burst.
      idleTimer = setTimeout(resetWorker, IDLE_WORKER_TIMEOUT_MS);
      resolve(event.data);
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      executor.postMessage(work);
    } catch {
      failed();
    }
  });
  signal?.throwIfAborted();
  if (reply.ok) return reply.value;
  if (reply.useWindow) return performIndexWork(work, signal);
  throw new Error('index_work_failed');
}

export function runIndexWork<T extends IndexWork>(
  work: T,
  signal?: AbortSignal,
): Promise<IndexResults[T['type']]> {
  const result = queue.then(() => execute(work, signal));
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function prepareIndexGrams(
  items: readonly StoredDocument[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<number, readonly string[]>> {
  const result = new Map<number, readonly string[]>();
  // Bound the number of large bodies cloned together and let new-mail extraction share the worker.
  for (let offset = 0; offset < items.length; offset += 8) {
    signal?.throwIfAborted();
    const batch = items.slice(offset, offset + 8).map(({ document, content }) => ({
      document,
      content: {
        ...content,
        values: content.values.map((value) => ({
          valueId: value.valueId,
          field: value.field,
          literalText: value.literalText,
          ...(value.quoteHeaderRanges ? { quoteHeaderRanges: value.quoteHeaderRanges } : {}),
          ...(value.sourceName === undefined ? {} : { sourceName: value.sourceName }),
          ...(content.normalizationVersion === NORMALIZATION_VERSION
            ? {}
            : { legacyNormalized: value.normalizedText }),
        })),
      },
    }));
    const rows = await runIndexWork({ type: 'grams', items: batch }, signal);
    for (const [docNo, grams] of rows) result.set(docNo, grams);
  }
  return result;
}
