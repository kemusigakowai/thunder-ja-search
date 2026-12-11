import { parseSearchQuery, parseStructuredQuery } from '../../search/query-parser';
import { SearchWorkerClient } from './search-worker-client';
import type { SearchInput, SearchResponse } from './search-worker-client';

export type SearchPageResponse = Extract<SearchResponse, { type: 'search.page' }>;

export interface PromotedPrefetch {
  worker: SearchWorkerClient;
  requestId: string;
  page?: SearchPageResponse;
}

/** 入力デバウンスと待機ワーカーによる先読み検索の寿命を管理する。 */
export class SearchPrefetch {
  private standby: SearchWorkerClient | null = null;
  private prefetch: {
    signature: string;
    id: string;
    page?: SearchPageResponse;
  } | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly workerFactory: () => Worker,
    private readonly onResponse: (response: SearchResponse) => void,
  ) {}

  get hasPendingTimer(): boolean {
    return this.debounceTimer !== null;
  }

  clearTimer(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  discard(): void {
    this.clearTimer();
    this.prefetch = null;
    this.standby?.cancel();
  }

  schedule(buildInput: () => { input: SearchInput; scopeSignature: string } | null): void {
    this.discard();
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      const prepared = buildInput();
      if (!prepared) return;
      this.standby ??= new SearchWorkerClient(this.workerFactory(), this.onResponse);
      this.prefetch = {
        signature: this.signature(prepared.input, prepared.scopeSignature),
        id: this.standby.start(prepared.input, false),
      };
    }, 300);
  }

  /** 先読みリクエストに対する応答を消費した場合は true を返す。 */
  acceptResponse(response: SearchResponse): boolean {
    if (this.prefetch?.id !== response.requestId) return false;
    if (response.type === 'search.page') {
      if (
        response.page.status.revision !== undefined &&
        response.page.snapshotRevision !== response.page.status.revision
      )
        this.discard();
      else this.prefetch.page = response;
    } else if (response.type !== 'search.preview' && response.type !== 'search.progress') {
      this.discard();
    }
    return true;
  }

  /** 条件が一致する先読みがあれば待機ワーカーを昇格して返す。 */
  tryPromote(
    input: SearchInput,
    scopeSignature: string,
    knownRevision: number | undefined,
    currentWorker: SearchWorkerClient,
  ): PromotedPrefetch | null {
    const cached = this.prefetch;
    if (
      this.standby &&
      cached &&
      cached.signature === this.signature(input, scopeSignature) &&
      (!cached.page ||
        knownRevision === undefined ||
        cached.page.page.snapshotRevision >= knownRevision)
    ) {
      const promoted = this.standby;
      this.standby = currentWorker;
      this.prefetch = null;
      return {
        worker: promoted,
        requestId: cached.id,
        ...(cached.page ? { page: cached.page } : {}),
      };
    }
    this.discard();
    return null;
  }

  dispose(): void {
    this.discard();
    this.standby?.dispose();
  }

  private signature(input: SearchInput, scopeSignature: string): string {
    const query = input.structuredQuery
      ? parseStructuredQuery(input.structuredQuery)
      : parseSearchQuery(input.text);
    return JSON.stringify({
      ...input,
      dateBounds: query.ok ? [query.value.fromInclusiveMs, query.value.toExclusiveMs] : null,
      text: input.structuredQuery ? undefined : input.text,
      scope: scopeSignature,
    });
  }
}
