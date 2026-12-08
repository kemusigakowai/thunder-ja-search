import type { ApiHeader, ApiMessageList } from '../thunderbird/api-types';
import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import { ThunderbirdGateway } from '../thunderbird/thunderbird-gateway';
import { BodyIndexer } from './body-indexer';
import { performanceRecorder } from '../diagnostics/performance-recorder';

interface Selection {
  readonly docId: string;
  readonly apiId: number;
  readonly expiresAtMs: number;
  readonly cacheable: boolean;
}
interface VerifiedCacheEntry {
  readonly apiId: number;
  readonly folderKey: string;
  readonly headerFingerprint: string;
  readonly documentVersion: number;
  readonly generation: number;
  readonly docNo: number;
  readonly expiresAtMs: number;
}
interface Candidate {
  readonly apiId: number;
  readonly label: string;
  readonly bodyStatus?: 'matched' | 'unverified';
}
type OpenResult =
  | { readonly kind: 'opened' | 'missing' }
  | {
      readonly kind: 'ambiguous';
      readonly candidates: readonly { selectionToken: string; label: string }[];
    };

const CACHE_TTL_MS = 300_000;

/** 保存した独自IDを、現在のAPIメールIDへ都度解決する。 */
export class MessageResolver {
  private readonly selections = new Map<string, Selection>();
  private readonly verifiedCache = new Map<string, VerifiedCacheEntry>();
  private readonly gateway = new ThunderbirdGateway();
  constructor(private readonly reader: IndexedDbIndexReader) {}

  async open(
    docId: string,
    selectionToken?: string,
    displayStarted?: () => void,
  ): Promise<OpenResult> {
    const item = await this.reader.getDocument(docId);
    if (!item || !(await this.isInScope(item.document.folderKey))) return { kind: 'missing' };

    this.expireEntries();
    if (selectionToken) {
      const selected = this.selections.get(selectionToken);
      if (!selected || selected.docId !== docId) return { kind: 'missing' };
      this.selections.delete(selectionToken);
      const header = await this.getHeader(selected.apiId);
      if (
        !header ||
        !(await this.matchesDocument(header, item.document)) ||
        !(await this.isInScope(item.document.folderKey))
      )
        return { kind: 'missing' };
      await this.openDisplay(header.id, displayStarted);
      if (selected.cacheable)
        this.cacheVerified(docId, item.document, item.content.generation, header.id);
      return { kind: 'opened' };
    }

    const cached = this.verifiedCache.get(docId);
    if (cached && this.cacheMatches(cached, item.document, item.content.generation)) {
      const header = await this.getHeader(cached.apiId);
      if (
        header &&
        (await this.matchesDocument(header, item.document)) &&
        (await this.isInScope(item.document.folderKey))
      ) {
        await this.openDisplay(header.id, displayStarted);
        return { kind: 'opened' };
      }
      this.verifiedCache.delete(docId);
    }

    let matching = await performanceRecorder.measure('message.resolve', () =>
      this.findCandidates(
        item.document.folderKey,
        item.document.headerMessageId,
        item.document.headerFingerprint,
        item.document.sentAtMs,
      ),
    );
    matching = await performanceRecorder.measure('message.resolve', () =>
      this.verifyBodies(matching, item),
    );
    if (!matching.length) return { kind: 'missing' };
    if (!(await this.isInScope(item.document.folderKey))) return { kind: 'missing' };
    if (matching.length === 1 && matching[0]?.bodyStatus !== 'unverified') {
      const first = matching[0];
      if (!first) return { kind: 'missing' };
      const current = await this.getHeader(first.apiId);
      if (
        !current ||
        !(await this.matchesDocument(current, item.document)) ||
        !(await this.isInScope(item.document.folderKey))
      )
        return { kind: 'missing' };
      await this.openDisplay(first.apiId, displayStarted);
      this.cacheVerified(docId, item.document, item.content.generation, first.apiId);
      return { kind: 'opened' };
    }
    const currentLevel = (await this.reader.readMeta()).contentLevel;
    return {
      kind: 'ambiguous',
      candidates: matching.map((candidate) => {
        const selectionToken = crypto.randomUUID();
        this.selections.set(selectionToken, {
          docId,
          apiId: candidate.apiId,
          expiresAtMs: Date.now() + CACHE_TTL_MS,
          cacheable: candidate.bodyStatus !== 'unverified',
        });
        const label =
          currentLevel === 'headers' && candidate.bodyStatus === 'matched'
            ? (candidate.label.split('\u0000')[0] ?? candidate.label)
            : candidate.label.replace('\u0000', ' ');
        return { selectionToken, label };
      }),
    };
  }

  private async isInScope(folderKey: string): Promise<boolean> {
    return (await this.reader.readScope()).some(
      (folder) => folder.folderKey === folderKey && folder.isSelected,
    );
  }

  private async openDisplay(apiId: number, displayStarted?: () => void): Promise<void> {
    await performanceRecorder.measure('message.open', async () => {
      const display = messenger.messageDisplay.open({ messageId: apiId, location: 'tab' });
      displayStarted?.();
      // Closing a new tab before MsgLoaded can leave the Thunderbird promise pending.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          display,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('message_open_timeout')), 30_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private expireEntries(): void {
    const now = Date.now();
    for (const [token, selection] of this.selections)
      if (selection.expiresAtMs < now) this.selections.delete(token);
    for (const [docId, entry] of this.verifiedCache)
      if (entry.expiresAtMs < now) this.verifiedCache.delete(docId);
  }

  private cacheMatches(
    entry: VerifiedCacheEntry,
    document: {
      readonly folderKey: string;
      readonly headerFingerprint: string;
      readonly version: number;
      readonly docNo: number;
    },
    generation: number,
  ): boolean {
    return (
      entry.folderKey === document.folderKey &&
      entry.headerFingerprint === document.headerFingerprint &&
      entry.documentVersion === document.version &&
      entry.generation === generation &&
      entry.docNo === document.docNo
    );
  }

  private cacheVerified(
    docId: string,
    document: {
      readonly folderKey: string;
      readonly headerFingerprint: string;
      readonly version: number;
      readonly docNo: number;
    },
    generation: number,
    apiId: number,
  ): void {
    this.verifiedCache.set(docId, {
      apiId,
      folderKey: document.folderKey,
      headerFingerprint: document.headerFingerprint,
      documentVersion: document.version,
      generation,
      docNo: document.docNo,
      expiresAtMs: Date.now() + CACHE_TTL_MS,
    });
  }

  private async getHeader(apiId: number): Promise<ApiHeader | null> {
    try {
      return await messenger.messages.get(apiId);
    } catch {
      return null;
    }
  }

  private async matchesDocument(
    header: ApiHeader,
    document: { readonly folderKey: string; readonly headerFingerprint: string },
  ): Promise<boolean> {
    return (
      header.folder?.id === document.folderKey &&
      (await this.gateway.headerFingerprint(header)) === document.headerFingerprint
    );
  }

  private async findCandidates(
    folderKey: string,
    headerMessageId: string | null,
    headerFingerprint: string,
    sentAtMs: number | null,
  ): Promise<Candidate[]> {
    const query = messenger.messages.query;
    const condition = headerMessageId
      ? { headerMessageId }
      : sentAtMs === null
        ? null
        : { fromDate: new Date(sentAtMs - 1000), toDate: new Date(sentAtMs + 1000) };
    if (query && condition) {
      try {
        const found = await this.collectCandidates(
          this.queryHeaders(query, { folderId: folderKey, includeSubFolders: false, ...condition }),
          folderKey,
          headerFingerprint,
        );
        if (found.length) return found;
      } catch {
        // query() は任意APIで、アカウント種別によっては拒否されるため一覧へ戻す。
      }
    }
    return this.collectCandidates(this.gateway.headers(folderKey), folderKey, headerFingerprint);
  }

  private async *queryHeaders(
    query: NonNullable<typeof messenger.messages.query>,
    condition: Parameters<NonNullable<typeof messenger.messages.query>>[0],
  ): AsyncGenerator<readonly ApiHeader[]> {
    let listId: string | null = null;
    try {
      let page: ApiMessageList = await query.call(messenger.messages, condition);
      while (true) {
        const cursor = page.id;
        listId = cursor;
        yield page.messages;
        if (!cursor) return;
        page = await messenger.messages.continueList(cursor);
      }
    } finally {
      if (listId) {
        try {
          await messenger.messages.abortList(listId);
        } catch {
          /* 一覧がすでに完了または期限切れになっている場合がある。 */
        }
      }
    }
  }

  private async collectCandidates(
    pages: AsyncGenerator<readonly ApiHeader[]>,
    folderKey: string,
    headerFingerprint: string,
  ): Promise<Candidate[]> {
    const matching: Candidate[] = [];
    for await (const headers of pages)
      for (const header of headers) {
        if (header.folder?.id !== folderKey) continue;
        if ((await this.gateway.headerFingerprint(header)) !== headerFingerprint) continue;
        matching.push({
          apiId: header.id,
          label: [header.subject.trim() || '（件名なし）', header.date?.toLocaleString()]
            .filter(Boolean)
            .join('　'),
        });
      }
    return matching;
  }

  private async verifyBodies(
    matching: Candidate[],
    item: Awaited<ReturnType<IndexedDbIndexReader['getDocument']>>,
  ): Promise<Candidate[]> {
    if (!item || !item.content.bodyFingerprint || matching.length <= 1) return matching;
    if (
      item.content.bodyState.kind === 'encrypted' ||
      (await this.reader.readMeta()).contentLevel === 'headers'
    )
      return matching;
    const verified: Candidate[] = [];
    for (const candidate of matching) {
      const content = await new BodyIndexer().fetch(
        candidate.apiId,
        item.document,
        item.content.generation,
        undefined,
        false,
      );
      if (content.bodyState.kind !== 'ready') {
        verified.push({ ...candidate, bodyStatus: 'unverified' });
        continue;
      }
      if (content.bodyFingerprint === item.content.bodyFingerprint) {
        const snippet =
          content.values.find((value) => value.field === 'body')?.literalText.slice(0, 120) ?? '';
        verified.push({
          ...candidate,
          bodyStatus: 'matched',
          label: snippet ? `${candidate.label}\u0000${snippet}` : candidate.label,
        });
      }
    }
    return verified;
  }
}
