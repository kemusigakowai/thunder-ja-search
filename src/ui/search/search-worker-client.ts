import type { StructuredQuery } from '../../search/structured-query';
import type { DocumentPreview } from '../../search/document-preview';
import { decodeDocumentPreview } from './document-preview';
import type { PageSize, SearchMode, SortOrder, SearchFilters } from '../../domain/models';
import { decodeDiagnostics, decodeHits, decodeSearchPage, isObject } from '../shared/view-models';
import type { DiagnosticsSnapshot, SearchPage } from '../shared/view-models';

export interface SearchInput {
  readonly groupThreads?: boolean;
  readonly includeSnippets?: boolean;
  readonly romaji?: boolean;
  readonly structuredQuery?: StructuredQuery;
  readonly text: string;
  readonly mode: SearchMode;
  readonly filters: SearchFilters;
  readonly pageSize?: PageSize;
  readonly sortOrder?: SortOrder;
  readonly useContacts: boolean;
}

export type SearchResponse =
  | { readonly requestId: string; readonly type: 'search.validated'; readonly valid: boolean }
  | {
      readonly requestId: string;
      readonly type: 'search.preview';
      readonly hits: SearchPage['hits'];
      readonly foundCount: number;
    }
  | { readonly requestId: string; readonly type: 'search.page'; readonly page: SearchPage }
  | {
      readonly requestId: string;
      readonly type: 'search.stale' | 'search.cancelled';
    }
  | { readonly requestId: string; readonly type: 'search.progress'; readonly scannedCount: number }
  | { readonly requestId: string; readonly type: 'search.failed'; readonly code: string };

interface DiagnosticsWaiter {
  readonly resolve: (snapshot: DiagnosticsSnapshot) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** WorkerはDB読取りだけを行い、clientが通信と破棄の寿命を管理する。 */
export class SearchWorkerClient {
  private pageSize: PageSize = 50;
  private currentRequestId: string | null = null;
  private isDisposed = false;
  private pendingPreview: { id: string; finish: (value: DocumentPreview | null) => void } | null =
    null;
  previewDocument(
    docId: string,
    query: string,
    mode: SearchMode,
    targets?: SearchFilters['targetFields'],
    structuredQuery?: StructuredQuery,
    filters?: SearchFilters,
    romaji = false,
    useContacts = false,
  ): Promise<DocumentPreview | null> {
    this.pendingPreview?.finish(null);
    if (this.isDisposed) return Promise.resolve(null);
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (value: DocumentPreview | null) => {
        clearTimeout(timer);
        this.pendingPreview = null;
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 10000);
      this.pendingPreview = { id, finish };
      this.worker.postMessage({
        version: 1,
        type: 'search.previewDocument',
        requestId: id,
        payload: {
          docId,
          searchRequestId: this.currentRequestId,
          query,
          mode,
          targets,
          structuredQuery,
          romaji,
          useContacts,
          excludeQuotes: filters?.excludeQuotes,
          excludeSignatures: filters?.excludeSignatures,
        },
      });
    });
  }
  private readonly diagnosticsWaiters = new Map<string, DiagnosticsWaiter>();
  private readonly handleMessage = (event: MessageEvent<unknown>): void => {
    const value = event.data;
    if (!isObject(value) || typeof value.requestId !== 'string') {
      return;
    }
    if (value.requestId === this.pendingPreview?.id) {
      this.pendingPreview.finish(
        value.version === 1 && value.type === 'search.document'
          ? decodeDocumentPreview(value.payload)
          : null,
      );
      return;
    }
    if (value.type === 'diagnostics.snapshot') {
      const waiter = this.diagnosticsWaiters.get(value.requestId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.diagnosticsWaiters.delete(value.requestId);
      try {
        waiter.resolve(decodeDiagnostics(value.payload));
      } catch {
        waiter.reject(new Error('invalid_response'));
      }
      return;
    }
    if (value.requestId !== this.currentRequestId) return;
    try {
      if (value.version !== 1) throw new Error('invalid_response');
      switch (value.type) {
        case 'search.validated':
          this.onResponse({
            type: 'search.validated',
            requestId: value.requestId,
            valid: value.payload === true,
          });
          return;
        case 'search.preview':
          if (
            !isObject(value.payload) ||
            typeof value.payload.foundCount !== 'number' ||
            !Number.isSafeInteger(value.payload.foundCount) ||
            value.payload.foundCount < 0
          )
            throw new Error('invalid_response');
          this.onResponse({
            requestId: value.requestId,
            type: 'search.preview',
            hits: decodeHits(value.payload.hits, this.pageSize),
            foundCount: value.payload.foundCount,
          });
          return;
        case 'search.page':
          this.onResponse({
            requestId: value.requestId,
            type: 'search.page',
            page: decodeSearchPage(value.payload, this.pageSize),
          });
          return;
        case 'search.stale':
        case 'search.cancelled':
          this.onResponse({ requestId: value.requestId, type: value.type });
          return;
        case 'search.progress':
          if (
            isObject(value.payload) &&
            typeof value.payload.scannedCount === 'number' &&
            Number.isSafeInteger(value.payload.scannedCount) &&
            value.payload.scannedCount >= 0
          )
            this.onResponse({
              requestId: value.requestId,
              type: 'search.progress',
              scannedCount: value.payload.scannedCount,
            });
          return;
        case 'search.failed': {
          const payload = value.payload;
          const code = isObject(payload) && typeof payload.code === 'string' ? payload.code : '';
          this.onResponse({ requestId: value.requestId, type: 'search.failed', code });
          return;
        }
        default:
          throw new Error('invalid_response');
      }
    } catch {
      this.onResponse({
        requestId: value.requestId,
        type: 'search.failed',
        code: 'invalid_response',
      });
    }
  };

  private readonly handleError = (): void => {
    if (this.currentRequestId !== null) {
      this.onResponse({
        requestId: this.currentRequestId,
        type: 'search.failed',
        code: 'worker_failed',
      });
    }
  };

  constructor(
    private readonly worker: Worker,
    private readonly onResponse: (response: SearchResponse) => void,
  ) {
    worker.addEventListener('message', this.handleMessage);
    worker.addEventListener('error', this.handleError);
    worker.addEventListener('messageerror', this.handleError);
  }

  readDiagnostics(timeoutMs = 1500): Promise<DiagnosticsSnapshot> {
    if (this.isDisposed) return Promise.reject(new Error('worker_disposed'));
    const requestId = crypto.randomUUID();
    return new Promise<DiagnosticsSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.diagnosticsWaiters.delete(requestId);
        reject(new Error('worker_timeout'));
      }, timeoutMs);
      this.diagnosticsWaiters.set(requestId, { resolve, reject, timer });
      this.worker.postMessage({ version: 1, type: 'diagnostics.read', requestId, payload: {} });
    });
  }

  start(input: SearchInput, preview = true): string {
    this.cancel();
    if (this.isDisposed) throw new Error('worker_disposed');
    const requestId = crypto.randomUUID();
    this.currentRequestId = requestId;
    this.pageSize = input.pageSize ?? 50;
    this.worker.postMessage({
      version: 1,
      type: 'search.start',
      requestId,
      payload: { ...input, preview },
    });
    return requestId;
  }

  validatePage(cursor: string): void {
    this.worker.postMessage({
      version: 1,
      type: 'search.validate',
      requestId: this.currentRequestId,
      payload: { cursor },
    });
  }

  gotoPage(
    cursor: string,
    pageIndex: number,
    sortOrder: SortOrder,
    includeSnippets?: boolean,
  ): void {
    if (this.currentRequestId === null || this.isDisposed) return;
    this.worker.postMessage({
      version: 1,
      type: 'search.goto',
      requestId: this.currentRequestId,
      payload: {
        cursor,
        pageIndex,
        sortOrder,
        ...(includeSnippets === undefined ? {} : { includeSnippets }),
      },
    });
  }

  cancel(): void {
    if (this.currentRequestId === null || this.isDisposed) return;
    this.worker.postMessage({
      version: 1,
      type: 'search.cancel',
      requestId: this.currentRequestId,
      payload: {},
    });
    this.currentRequestId = null;
  }

  dispose(): void {
    this.cancel();
    this.isDisposed = true;
    this.pendingPreview?.finish(null);
    for (const [requestId, waiter] of this.diagnosticsWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('worker_disposed'));
      this.diagnosticsWaiters.delete(requestId);
    }
    this.worker.removeEventListener('message', this.handleMessage);
    this.worker.removeEventListener('error', this.handleError);
    this.worker.removeEventListener('messageerror', this.handleError);
    this.worker.terminate();
  }
}
