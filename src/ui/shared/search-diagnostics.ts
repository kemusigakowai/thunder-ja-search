import { decodeDiagnostics, isObject, type DiagnosticsSnapshot } from './view-models';

const channelName = 'thunder-ja-search.diagnostics';
const MAX_DIAGNOSTIC_TABS = 16;
const ACK_WINDOW_MS = 80;
const MAX_COLLECT_MS = 1750; // Includes the search worker's own 1500 ms timeout.

interface SearchDiagnostics {
  ui: DiagnosticsSnapshot;
  worker: DiagnosticsSnapshot | null;
}

export function provideSearchDiagnostics(
  snapshot: () => Promise<SearchDiagnostics>,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  const channel = new BroadcastChannel(channelName);
  const tabId = crypto.randomUUID();
  signal.addEventListener('abort', () => channel.close(), { once: true });
  channel.onmessage = async ({ data }: MessageEvent<unknown>) => {
    if (signal.aborted || !isObject(data) || typeof data.id !== 'string') return;
    const id = data.id;
    if (data.type === 'request') {
      channel.postMessage({ type: 'ack', id, tabId, targeted: true });
      if (data.targeted === true) return;
    } else if (data.type !== 'collect' || data.tabId !== tabId) return;

    // A legacy collector expects its response on the shared channel. New
    // collectors admit tabs before taking snapshots and receive them privately.
    let page: SearchDiagnostics | undefined;
    try {
      page = await snapshot();
    } catch {
      // A failed tab must also release the collector's pending slot.
    }
    if (signal.aborted) return;
    const reply = data.type === 'collect' ? new BroadcastChannel(channelName + '.' + id) : channel;
    try {
      reply.postMessage(
        page ? { type: 'response', id, tabId, page } : { type: 'failed', id, tabId },
      );
    } finally {
      if (reply !== channel) reply.close();
    }
  };
}

export async function collectSearchDiagnostics(signal?: AbortSignal): Promise<SearchDiagnostics[]> {
  if (signal?.aborted) return [];
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(channelName);
  const replies = new BroadcastChannel(channelName + '.' + id);
  const pages: SearchDiagnostics[] = [];
  const admitted = new Set<string>();
  const pending = new Set<string>();
  let discoveryClosed = false;
  let finish!: () => void;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve) => {
      finish = resolve;
      const checkReady = () => {
        if (pages.length === MAX_DIAGNOSTIC_TABS || (discoveryClosed && !pending.size)) finish();
      };
      ackTimer = setTimeout(() => {
        discoveryClosed = true;
        checkReady();
      }, ACK_WINDOW_MS);
      maxTimer = setTimeout(finish, MAX_COLLECT_MS);
      signal?.addEventListener('abort', finish, { once: true });
      const receive = ({ data }: MessageEvent<unknown>) => {
        if (!isObject(data) || data.id !== id) return;
        const tabId = typeof data.tabId === 'string' && data.tabId ? data.tabId : undefined;
        if (data.type === 'ack') {
          if (!tabId || admitted.has(tabId) || admitted.size >= MAX_DIAGNOSTIC_TABS) return;
          admitted.add(tabId);
          pending.add(tabId);
          if (data.targeted === true) channel.postMessage({ type: 'collect', id, tabId });
          return;
        }
        if (data.type !== 'failed' && data.type !== 'response') return;
        const responder = tabId ?? crypto.randomUUID();
        if (!pending.delete(responder)) {
          // Older providers may only send a response, without announcing their tab.
          if (
            data.type !== 'response' ||
            admitted.has(responder) ||
            admitted.size >= MAX_DIAGNOSTIC_TABS
          )
            return;
          admitted.add(responder);
        }
        if (data.type === 'response' && isObject(data.page)) {
          try {
            pages.push({
              ui: decodeDiagnostics(data.page.ui),
              worker: data.page.worker === null ? null : decodeDiagnostics(data.page.worker),
            });
          } catch {
            // An older or malformed snapshot cannot enter the export.
          }
        }
        checkReady();
      };
      channel.onmessage = replies.onmessage = receive;
      channel.postMessage({ type: 'request', id, targeted: true });
    });
    return pages;
  } finally {
    signal?.removeEventListener('abort', finish);
    clearTimeout(ackTimer);
    clearTimeout(maxTimer);
    replies.close();
    channel.close();
  }
}
