import { compareSearchHits } from '../../../src/search/result-order';
import { matchHeaderFilters } from '../../../src/search/document-matcher';
import { describe, expect, it } from 'vitest';
import type {
  ContactRecord,
  FolderRecord,
  IndexMeta,
  IndexStatus,
  StoredDocument,
} from '../../../src/domain/models';
import {
  SearchWorkerHost,
  type SearchWorkerReader,
  type WorkerSearchReply,
} from '../../../src/workers/search-worker-host';

const meta: IndexMeta = {
  revision: 1,
  scopeRevision: 1,
  generation: 1,
  indexStrategy: 'text',
  postingsComplete: false,
  postingsBuildCursor: null,
  nextDocNo: 1000,
  isPaused: false,
  isRunning: false,
  discoveredCount: 0,
  lastCheckedAtMs: null,
};
const status: IndexStatus = {
  documentCount: 0,
  readyCount: 0,
  pendingCount: 0,
  failedCount: 0,
  encryptedCount: 0,
  unavailableCount: 0,
  isRunning: false,
  isPaused: false,
  discoveredCount: 0,
  lastCheckedAtMs: null,
};
const scope: readonly FolderRecord[] = [
  {
    folderKey: 'selected',
    accountName: 'a',
    name: 'selected',
    isSelected: true,
    accountId: 'a',
    path: 'selected',
    specialUse: [],
  },
];
function document(docNo: number, subject = 'needle'): StoredDocument {
  return {
    document: {
      docId: `doc-${docNo}`,
      docNo,
      folderKey: 'selected',
      version: 1,
      headerMessageId: null,
      sentAtMs: docNo,
      subject,
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerFingerprint: `fp-${docNo}`,
    },
    content: {
      generation: 1,
      docNo,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [
        {
          field: 'body',
          valueId: `body-${docNo}`,
          literalText: 'needle',
          normalizedText: 'needle',
        },
      ],
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
    },
  };
}
class Reader implements SearchWorkerReader {
  meta = { ...meta };
  documents: readonly StoredDocument[] = [];
  scans = 0;
  statusCalls = 0;
  changeAtStatus = false;
  async readMeta(): Promise<IndexMeta> {
    return { ...this.meta };
  }
  async readScope(): Promise<readonly FolderRecord[]> {
    return scope;
  }
  async readContacts(): Promise<readonly ContactRecord[]> {
    return [];
  }
  async status(): Promise<IndexStatus> {
    this.statusCalls += 1;
    if (this.changeAtStatus) this.meta = { ...this.meta, revision: this.meta.revision + 1 };
    return status;
  }
  async *iterateRanked(
    ...[query, , filters, selected, , , , order]: Parameters<SearchWorkerReader['iterateRanked']>
  ): AsyncGenerator<readonly StoredDocument[]> {
    this.scans++;
    const rows = this.documents
      .filter((row) => matchHeaderFilters(row.document, query, filters, selected))
      .sort((a, b) => compareSearchHits(a.document, b.document, order));
    for (let index = 0; index < rows.length; index += 10) yield rows.slice(index, index + 10);
  }
}
function start(requestId: string) {
  return {
    version: 1,
    requestId,
    type: 'search.start',
    payload: {
      text: 'needle',
      mode: 'normalized',
      useContacts: false,
      filters: {
        folderKeys: [],
        fromInclusiveMs: null,
        toExclusiveMs: null,
        isRead: null,
        isFlagged: null,
        hasAttachments: null,
      },
    },
  };
}
function pages(replies: readonly WorkerSearchReply[]) {
  return replies.filter((reply) => reply.type === 'search.page');
}
function next(requestId: string, cursor: string) {
  return { version: 1, requestId, type: 'search.next', payload: { cursor } };
}
function pageAt(replies: readonly WorkerSearchReply[], index: number): WorkerSearchReply {
  const page = pages(replies)[index];
  if (page === undefined) throw new Error(`missing page ${index}`);
  return page;
}
function cursor(value: string | null): string {
  if (value === null) throw new Error('expected next cursor');
  return value;
}

describe('search result cache and page boundaries', () => {
  it('hydrates excerpt text from the list cursor without rescanning the search', async () => {
    const reader = new Reader();
    reader.documents = [document(1)];
    Object.assign(reader, {
      getDocuments: async (ids: readonly string[]) =>
        reader.documents.filter((row) => ids.includes(row.document.docId)),
    });
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      Date.now,
      () => 'cursor',
      async () => {},
    );
    try {
      const request = start('list');
      await host.handle({ ...request, payload: { ...request.payload, includeSnippets: false } });
      expect(pageAt(replies, 0).payload).toMatchObject({
        total: 1,
        hits: [{ docId: 'doc-1', snippet: '', snippetHighlights: [] }],
      });
      await host.handle({
        version: 1,
        type: 'search.goto',
        requestId: 'list',
        payload: { cursor: 'cursor', pageIndex: 0, includeSnippets: true },
      });
      expect(pageAt(replies, 1).payload).toMatchObject({
        total: 1,
        hits: [
          {
            docId: 'doc-1',
            snippet: 'needle',
            snippetHighlights: [{ startUtf16: 0, endUtf16: 6 }],
          },
        ],
      });
      expect(reader.scans).toBe(1);
    } finally {
      host.dispose();
    }
  });

  it('does not emit an empty third page for exactly 100 hits and reuses the scan', async () => {
    const reader = new Reader();
    reader.documents = Array.from({ length: 100 }, (_, i) => document(i + 1));
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      Date.now,
      () => `cursor-${pages(replies).length + 1}`,
      async () => {},
    );
    await host.handle(start('exact'));
    const first = pageAt(replies, 0).payload as { nextCursor: string | null };
    expect(first.nextCursor).toBeTruthy();
    await host.handle(next('exact', cursor(first.nextCursor)));
    const second = pageAt(replies, 1).payload as {
      hits: readonly unknown[];
      nextCursor: string | null;
    };
    expect(second.hits).toHaveLength(50);
    expect(second.nextCursor).toBeNull();
    expect(pages(replies)).toHaveLength(2);
    expect(reader.scans).toBe(1);
  });

  it('pages beyond the old display-cache limit with compact IDs and fetches only the next page', async () => {
    const reader = new Reader();
    reader.documents = Array.from({ length: 120 }, (_, i) =>
      document(i + 1, `needle-${'x'.repeat(100_000)}`),
    );
    let hydrated = 0;
    const batchReader = Object.assign(reader, {
      async getDocuments(ids: readonly string[]) {
        hydrated += ids.length;
        const selected = new Set(ids);
        return reader.documents.filter((row) => selected.has(row.document.docId));
      },
    });
    const replies: WorkerSearchReply[] = [];
    let token = 0;
    const host = new SearchWorkerHost(
      batchReader,
      (reply) => replies.push(reply),
      Date.now,
      () => `compact-${++token}`,
      async () => {},
    );
    await host.handle(start('compact'));
    const allIds: string[] = [];
    let page = pageAt(replies, 0).payload as {
      total: number;
      nextCursor: string | null;
      hits: { docId: string }[];
    };
    allIds.push(...page.hits.map((hit) => hit.docId));
    expect(hydrated).toBe(0);
    for (let index = 1; page.nextCursor !== null; index++) {
      await host.handle(next('compact', page.nextCursor));
      page = pageAt(replies, index).payload as typeof page;
      expect(page.total).toBe(120);
      allIds.push(...page.hits.map((hit) => hit.docId));
    }
    expect(reader.scans).toBe(1);
    expect(hydrated).toBe(70);
    expect(allIds).toEqual(Array.from({ length: 120 }, (_, index) => `doc-${120 - index}`));
    host.dispose();
  });

  it('falls back after the 8 MiB estimate without truncating totals or pages', async () => {
    const reader = new Reader();
    reader.documents = Array.from({ length: 120 }, (_, i) =>
      document(i + 1, `needle-${'x'.repeat(100_000)}`),
    );
    const replies: WorkerSearchReply[] = [];
    let token = 0;
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      Date.now,
      () => `cursor-${++token}`,
      async () => {},
    );
    await host.handle(start('overflow'));
    let page = pageAt(replies, 0).payload as { total: number; nextCursor: string | null };
    expect(page.total).toBe(120);
    expect(page.nextCursor).toBeTruthy();
    await host.handle(next('overflow', cursor(page.nextCursor)));
    page = pageAt(replies, 1).payload as typeof page;
    expect(page.nextCursor).toBeTruthy();
    await host.handle(next('overflow', cursor(page.nextCursor)));
    page = pageAt(replies, 2).payload as typeof page;
    expect(page.nextCursor).toBeNull();
    expect(page.total).toBe(120);
    expect(reader.scans).toBe(3);
  });

  it.each(['added', 'removed', 'updated'] as const)(
    'checks cached page members across ordinary index revisions (%s)',
    async (change) => {
      const data = new Reader();
      const reader = Object.assign(data, {
        async getDocuments(ids: readonly string[]) {
          return data.documents.filter((row) => ids.includes(row.document.docId));
        },
      });
      reader.documents = Array.from({ length: 51 }, (_, i) => document(i + 1));
      const replies: WorkerSearchReply[] = [];
      const host = new SearchWorkerHost(
        reader,
        (r) => replies.push(r),
        Date.now,
        () => 'page',
        async () => {},
      );
      await host.handle(start('cache'));
      reader.meta = { ...reader.meta, revision: 2 };
      if (change === 'added') reader.documents = [...reader.documents, document(52)];
      else if (change === 'removed')
        reader.documents = reader.documents.filter((r) => r.document.docNo !== 1);
      else
        reader.documents = reader.documents.map((r) =>
          r.document.docNo === 1 ? { ...r, document: { ...r.document, version: 2 } } : r,
        );
      await host.handle(next('cache', 'page'));
      if (change === 'added')
        expect(pageAt(replies, 1).payload).toMatchObject({
          hits: [{ docId: 'doc-1' }],
          total: 51,
          snapshotRevision: 1,
          status: { revision: 2 },
        });
      else expect(replies.at(-1)?.type).toBe('search.stale');
      expect(reader.scans).toBe(1);
    },
  );

  it('reports revision drift even when a mail arrives after status was read', async () => {
    const reader = new Reader();
    reader.documents = [document(1)];
    reader.changeAtStatus = true;
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      Date.now,
      () => 'cursor',
      async () => {},
    );
    await host.handle(start('status-stale'));
    expect(replies.some((reply) => reply.type === 'search.stale')).toBe(false);
    expect(pageAt(replies, 0).payload).toMatchObject({
      snapshotRevision: 1,
      status: { revision: 2 },
      total: 1,
    });
  });
});
