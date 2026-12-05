import { decodeDiagnostics, isObject, type DiagnosticsSnapshot } from './view-models';

const channelName = 'thunder-ja-search.diagnostics';
interface SearchDiagnostics {
  ui: DiagnosticsSnapshot;
  worker: DiagnosticsSnapshot | null;
}

// Settings can collect the anonymous counters from each currently open search tab.
export function provideSearchDiagnostics(
  snapshot: () => Promise<SearchDiagnostics>,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  const channel = new BroadcastChannel(channelName);
  signal.addEventListener('abort', () => channel.close(), { once: true });
  channel.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!isObject(data) || data.type !== 'request' || typeof data.id !== 'string') return;
    void snapshot()
      .then((page) => {
        if (!signal.aborted) channel.postMessage({ type: 'response', id: data.id, page });
      })
      .catch(() => undefined);
  };
}

export async function collectSearchDiagnostics(): Promise<SearchDiagnostics[]> {
  const channel = new BroadcastChannel(channelName);
  const id = crypto.randomUUID();
  const pages: SearchDiagnostics[] = [];
  try {
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!isObject(data) || data.type !== 'response' || data.id !== id || !isObject(data.page))
        return;
      try {
        pages.push({
          ui: decodeDiagnostics(data.page.ui),
          worker: data.page.worker === null ? null : decodeDiagnostics(data.page.worker),
        });
      } catch {
        // A tab running a different extension version may use an older response format.
      }
    };
    channel.postMessage({ type: 'request', id });
    await new Promise((resolve) => setTimeout(resolve, 1750));
    return pages;
  } finally {
    channel.close();
  }
}
