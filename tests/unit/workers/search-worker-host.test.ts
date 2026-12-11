import { compareSearchHits } from '../../../src/search/result-order';
import { matchHeaderFilters } from '../../../src/search/document-matcher';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  type ContactRecord,
  type FolderRecord,
  type IndexMeta,
  type IndexStatus,
  type SearchPage,
  type StoredDocument,
} from '../../../src/domain/models';
import {
  SearchWorkerHost,
  type SearchWorkerReader,
  type WorkerSearchReply,
} from '../../../src/workers/search-worker-host';

const INITIAL_META: IndexMeta = {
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

const STATUS: IndexStatus = {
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

function folder(folderKey: string, isSelected: boolean): FolderRecord {
  return {
    folderKey,
    accountName: 'Account',
    name: folderKey,
    isSelected,
    accountId: 'account-1',
    path: folderKey,
    specialUse: [],
  };
}

function storedDocument(docNo: number, folderKey = 'selected'): StoredDocument {
  return {
    document: {
      docId: `doc-${docNo}`,
      docNo,
      folderKey,
      version: 1,
      headerMessageId: null,
      sentAtMs: docNo,
      subject: `subject ${docNo}`,
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerFingerprint: `fingerprint-${docNo}`,
    },
    content: {
      generation: 1,
      docNo,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [
        {
          field: 'body',
          valueId: `body:${docNo}`,
          literalText: 'needle body',
          normalizedText: 'needle body',
        },
      ],
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
    },
  };
}

class FakeReader implements SearchWorkerReader {
  meta = { ...INITIAL_META };
  documents: readonly StoredDocument[] = [];
  scope: readonly FolderRecord[] = [folder('selected', true)];
  contacts: readonly ContactRecord[] = [];

  async readMeta(): Promise<IndexMeta> {
    return { ...this.meta };
  }
  async *iterateRanked(
    ...[query, , filters, selected, , , , order]: Parameters<SearchWorkerReader['iterateRanked']>
  ): AsyncGenerator<readonly StoredDocument[]> {
    const rows = this.documents
      .filter((row) => matchHeaderFilters(row.document, query, filters, selected))
      .sort((a, b) => compareSearchHits(a.document, b.document, order));
    for (let index = 0; index < rows.length; index += 10) yield rows.slice(index, index + 10);
  }
  async readScope(): Promise<readonly FolderRecord[]> {
    return this.scope;
  }
  async readContacts(): Promise<readonly ContactRecord[]> {
    return this.contacts;
  }
  async status(): Promise<IndexStatus> {
    return STATUS;
  }
}

function start(requestId: string) {
  return {
    version: 1,
    requestId,
    type: 'search.start',
    payload: { text: 'needle', mode: 'normalized', filters: EMPTY_FILTERS, useContacts: false },
  };
}

function repliesOfType(replies: readonly WorkerSearchReply[], type: WorkerSearchReply['type']) {
  return replies.filter((reply) => reply.type === type);
}

describe('SearchWorkerHost', () => {
  it('uses the Japanese hierarchy for the result and preview folder label', async () => {
    const reader = new FakeReader();
    reader.scope = [
      { ...folder('selected', true), name: '受信トレイ / 重要案件 / 2026年度', path: '/%E9%87%8D' },
    ];
    reader.documents = [storedDocument(1)];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(reader, (reply) => replies.push(reply));
    await host.handle(start('folder-name'));
    expect(repliesOfType(replies, 'search.page')[0]?.payload).toMatchObject({
      hits: [{ folderName: expect.stringContaining('受信トレイ / 重要案件 / 2026年度') }],
    });
  });

  it('returns newest-first pages, exact totals, and a request-bound cursor', async () => {
    const reader = new FakeReader();
    reader.documents = Array.from({ length: 60 }, (_, index) => storedDocument(index + 1));
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor-1',
      async () => {},
    );

    await host.handle(start('request-1'));
    const first = repliesOfType(replies, 'search.page')[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    const firstPage = first.payload as {
      hits: readonly { docId: string }[];
      total: number;
      nextCursor: string | null;
    };
    expect(firstPage.total).toBe(60);
    expect(firstPage.hits.map(({ docId }) => docId)).toEqual(
      Array.from({ length: 50 }, (_, index) => `doc-${60 - index}`),
    );
    expect(firstPage.nextCursor).toBe('cursor-1');

    await host.handle({
      version: 1,
      requestId: 'request-1',
      type: 'search.next',
      payload: { cursor: 'cursor-1' },
    });
    const pages = repliesOfType(replies, 'search.page');
    const secondPage = pages[1]?.payload as {
      hits: readonly { docId: string }[];
      total: number;
      nextCursor: string | null;
    };
    expect(secondPage.total).toBe(60);
    expect(secondPage.hits.map(({ docId }) => docId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `doc-${10 - index}`),
    );
    expect(secondPage.nextCursor).toBeNull();
  });

  it('reuses search directory matches in preview and rechecks them after a contacts revision', async () => {
    const reader = new FakeReader();
    const original = storedDocument(1);
    const box = {
      recipientKind: 'cc' as const,
      address: 'desk@example.invalid',
      headerText: 'Team <desk@example.invalid>',
      displayName: 'Team',
    };
    reader.documents = [{ ...original, document: { ...original.document, toValues: [box] } }];
    reader.contacts = [{ contactId: 'desk', names: ['email'], addresses: [box.address] }];
    const readContacts = vi.spyOn(reader, 'readContacts');
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      Object.assign(reader, { getDocuments: async () => reader.documents }),
      (reply) => replies.push(reply),
    );
    await host.handle({
      version: 1,
      type: 'search.start',
      requestId: 'contact-search',
      payload: {
        text: 'email',
        romaji: true,
        mode: 'normalized',
        filters: EMPTY_FILTERS,
        useContacts: true,
      },
    });
    const preview = async () => {
      await host.handle({
        version: 1,
        type: 'search.previewDocument',
        requestId: 'contact-preview',
        payload: {
          searchRequestId: 'contact-search',
          docId: 'doc-1',
          query: 'email',
          romaji: true,
          mode: 'normalized',
          useContacts: true,
        },
      });
      return replies.at(-1)?.payload;
    };
    expect(await preview()).toMatchObject({ ccHighlights: [{ startUtf16: 6, endUtf16: 26 }] });
    expect(readContacts).toHaveBeenCalledTimes(1);
    reader.contacts = [];
    reader.meta = { ...reader.meta, contactsRevision: (reader.meta.contactsRevision ?? 0) + 1 };
    expect(await preview()).toMatchObject({ ccHighlights: [] });
    expect(readContacts).toHaveBeenCalledTimes(2);
  });

  it('checks current scope, storage level and generation on direct preview reads', async () => {
    const reader = new FakeReader();
    let row = storedDocument(1);
    const getDocuments = vi.fn(async () => [row]);
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(Object.assign(reader, { getDocuments }), (reply) =>
      replies.push(reply),
    );
    const preview = async (payload: Record<string, unknown> = {}) => {
      await host.handle({
        version: 1,
        type: 'search.previewDocument',
        requestId: 'preview',
        payload: {
          docId: 'doc-1',
          mode: 'normalized',
          query: 'needle',
          ...payload,
        },
      });
      return replies.at(-1)?.payload;
    };
    expect(await preview()).toMatchObject({ text: 'needle body' });
    reader.scope = [folder('selected', false)];
    expect(await preview()).toBeNull();
    reader.scope = [folder('selected', true)];
    reader.meta = { ...reader.meta, contentLevel: 'headers' };
    expect(await preview()).toMatchObject({
      text: '',
      ranges: [],
      attachments: [],
      bodyState: 'pending',
    });
    reader.meta = { ...reader.meta, contentLevel: 'body' };
    row = { ...row, content: { ...row.content, bodyState: { kind: 'encrypted', checkedAtMs: 1 } } };
    expect(await preview()).toMatchObject({
      text: '',
      ranges: [],
      attachments: [],
      bodyState: 'encrypted',
    });
    expect(await preview({ structuredQuery: { tokens: [{}], freeTerms: [] } })).toBeNull();
    getDocuments.mockImplementationOnce(async () => {
      reader.meta.scopeRevision++;
      return [row];
    });
    expect(await preview()).toBeNull();
    reader.meta.generation++;
    expect(await preview()).toBeNull();
  });

  it('applies the selected-folder scope even when the UI filter is empty', async () => {
    const reader = new FakeReader();
    reader.scope = [folder('selected', true), folder('excluded', false)];
    reader.documents = [storedDocument(1, 'selected'), storedDocument(2, 'excluded')];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {},
    );

    await host.handle(start('scoped'));
    const page = repliesOfType(replies, 'search.page')[0]?.payload as {
      hits: readonly { docId: string }[];
    };
    expect(page.hits.map(({ docId }) => docId)).toEqual(['doc-1']);
  });

  it('rejects a cursor used by a different request', async () => {
    const reader = new FakeReader();
    reader.documents = Array.from({ length: 60 }, (_, index) => storedDocument(index + 1));
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor-1',
      async () => {},
    );

    await host.handle(start('owner'));
    await host.handle({
      version: 1,
      requestId: 'other',
      type: 'search.next',
      payload: { cursor: 'cursor-1' },
    });
    expect(repliesOfType(replies, 'search.failed').at(-1)?.payload).toEqual({
      code: 'cursor_expired',
    });
  });

  it('keeps a search valid during rebuild progress and invalidates it on the active generation switch', async () => {
    for (const switched of [false, true]) {
      const reader = new FakeReader();
      reader.meta = {
        ...reader.meta,
        indexStrategy: 'ngram',
        postingsNormalizationVersion: 3,
        postingsComplete: true,
        postingsGeneration: 1,
      };
      reader.documents = [storedDocument(1)];
      const replies: WorkerSearchReply[] = [];
      const host = new SearchWorkerHost(
        reader,
        (reply) => replies.push(reply),
        () => 10,
        () => 'token',
        async () => {
          reader.meta = {
            ...reader.meta,
            postingsBuildCursor: 'progress',
            postingsBuild: { generation: 2, cursor: 'progress', processed: 1, total: 1 },
            ...(switched ? { postingsGeneration: 2 } : {}),
          };
        },
      );
      await host.handle(start('rebuild-search'));
      expect(repliesOfType(replies, 'search.page')).toHaveLength(switched ? 0 : 1);
      expect(repliesOfType(replies, 'search.stale')).toHaveLength(switched ? 1 : 0);
      host.dispose();
    }
  });

  it('completes a scan across a content update and reports both revisions', async () => {
    const reader = new FakeReader();
    reader.documents = [storedDocument(1)];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {
        reader.meta = { ...reader.meta, revision: reader.meta.revision + 1 };
      },
    );

    await host.handle(start('updating'));
    expect(repliesOfType(replies, 'search.stale')).toHaveLength(0);
    expect(repliesOfType(replies, 'search.page')[0]?.payload).toMatchObject({
      snapshotRevision: 1,
      status: { revision: 2 },
      total: 1,
    });
  });

  it.each([
    { generation: 2 },
    { scopeRevision: 2 },
    { contentLevel: 'headers' as const },
    { postingsNormalizationVersion: 7 },
  ])('invalidates a structural change %o', async (change) => {
    const reader = new FakeReader();
    reader.documents = [storedDocument(1)];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (r) => replies.push(r),
      () => 0,
      () => 'token',
      async () => {
        reader.meta = { ...reader.meta, ...change };
      },
    );
    await host.handle(start('changed'));
    expect(repliesOfType(replies, 'search.stale')).toHaveLength(1);
    expect(repliesOfType(replies, 'search.page')).toHaveLength(0);
  });

  it.each(['fast', 'slow', 'cancel'] as const)(
    'delays the preview and never leaves one after completion (%s)',
    async (kind) => {
      vi.useFakeTimers();
      try {
        const row = storedDocument(1);
        const reader = Object.assign(new FakeReader(), {
          async *iterateRanked() {
            yield [
              {
                ...row,
                document: { ...row.document, isRead: false, isFlagged: true, hasAttachments: null },
              },
            ];
            await new Promise<void>((resolve) => setTimeout(resolve, kind === 'fast' ? 80 : 500));
          },
        });
        const replies: WorkerSearchReply[] = [];
        const host = new SearchWorkerHost(
          reader,
          (r) => replies.push(r),
          Date.now,
          () => 'cursor',
          async () => {},
        );
        const req = start('preview');
        const pending = host.handle({ ...req, payload: { ...req.payload, preview: true } });
        await vi.advanceTimersByTimeAsync(149);
        expect(repliesOfType(replies, 'search.preview')).toHaveLength(0);
        if (kind === 'cancel')
          await host.handle({ version: 1, type: 'search.cancel', requestId: req.requestId });
        await vi.advanceTimersByTimeAsync(1);
        const previews = repliesOfType(replies, 'search.preview');
        expect(previews).toHaveLength(kind === 'slow' ? 1 : 0);
        if (kind === 'slow')
          expect(previews[0]?.payload).toMatchObject({
            foundCount: 1,
            hits: [{ isRead: false, isFlagged: true, hasAttachments: null }],
          });
        await vi.advanceTimersByTimeAsync(500);
        await pending;
        expect(repliesOfType(replies, 'search.preview')).toHaveLength(kind === 'slow' ? 1 : 0);
        expect(repliesOfType(replies, 'search.page')).toHaveLength(kind === 'cancel' ? 0 : 1);
        host.dispose();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('stops before returning a page when cancelled at a batch boundary', async () => {
    const reader = new FakeReader();
    reader.documents = Array.from({ length: 30 }, (_, index) => storedDocument(index + 1));
    const replies: WorkerSearchReply[] = [];
    let cancelRequest: Promise<void> | undefined;
    const host = new SearchWorkerHost(
      reader,
      (reply) => {
        replies.push(reply);
        if (reply.type === 'search.progress' && cancelRequest === undefined) {
          cancelRequest = host.handle({
            version: 1,
            requestId: 'cancel-me',
            type: 'search.cancel',
          });
        }
      },
      () => 10,
      () => 'cursor',
      async () => {},
    );

    await host.handle(start('cancel-me'));
    if (cancelRequest !== undefined) await cancelRequest;
    expect(repliesOfType(replies, 'search.cancelled')).toHaveLength(1);
    expect(repliesOfType(replies, 'search.page')).toHaveLength(0);
  });

  it('matches contact aliases with the ranked reader', async () => {
    const reader = new FakeReader();
    const base = storedDocument(1);
    reader.documents = [
      {
        ...base,
        document: {
          ...base.document,
          fromValues: [
            {
              headerText: 'Tanaka <tanaka@example.test>',
              displayName: 'Tanaka',
              address: 'tanaka@example.test',
            },
          ],
        },
      },
    ];

    reader.contacts = [
      { contactId: 'contact-1', names: ['田中'], addresses: ['tanaka@example.test'] },
    ];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {},
    );

    await host.handle({
      ...start('contact-search'),
      payload: {
        ...start('contact-search').payload,
        text: 'from:田中',
        useContacts: true,
        filters: { ...EMPTY_FILTERS, targetFields: ['body'] },
      },
    });

    const page = repliesOfType(replies, 'search.page')[0]?.payload as {
      hits: readonly { docId: string }[];
    };
    expect(page.hits.map(({ docId }) => docId)).toEqual(['doc-1']);
  });

  it('searches documents while text strategy is active', async () => {
    const reader = new FakeReader();
    reader.documents = [storedDocument(1)];

    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {},
    );

    await host.handle(start('text-strategy'));

    const page = repliesOfType(replies, 'search.page')[0]?.payload as {
      hits: readonly { docId: string }[];
    };
    expect(page.hits.map(({ docId }) => docId)).toEqual(['doc-1']);
  });

  it('passes complete ngram metadata to the ranked reader and checks final matches', async () => {
    const reader = new FakeReader();
    reader.meta = {
      ...reader.meta,
      indexStrategy: 'ngram',
      postingsComplete: true,
      postingsNormalizationVersion: 3,
    };
    const matching = storedDocument(1);
    reader.documents = [matching];

    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {},
    );

    const candidates = vi.spyOn(reader, 'iterateRanked');
    await host.handle(start('ngram-strategy'));
    expect(candidates).toHaveBeenCalledWith(
      expect.anything(),
      'normalized',
      EMPTY_FILTERS,
      new Set(['selected']),
      [],
      reader.meta,
      expect.any(Function),
      'desc',
      expect.anything(),
      expect.anything(),
    );

    const page = repliesOfType(replies, 'search.page')[0]?.payload as {
      hits: readonly { docId: string }[];
      total: number;
    };
    expect(page.hits.map(({ docId }) => docId)).toEqual(['doc-1']);
    expect(page.total).toBe(1);
  });

  it.each([false, true])(
    'finds results with incomplete or legacy index metadata (%s)',
    async (complete) => {
      const reader = new FakeReader();
      reader.meta = {
        ...reader.meta,
        indexStrategy: 'ngram',
        postingsComplete: complete,
      };
      reader.documents = [storedDocument(1)];

      const replies: WorkerSearchReply[] = [];
      const host = new SearchWorkerHost(
        reader,
        (reply) => replies.push(reply),
        () => 10,
        () => 'cursor',
        async () => {},
      );

      await host.handle(start('incomplete-ngram'));

      const page = repliesOfType(replies, 'search.page')[0]?.payload as {
        hits: readonly { docId: string }[];
      };
      expect(page.hits.map(({ docId }) => docId)).toEqual(['doc-1']);
    },
  );

  it('returns stale when the index strategy changes during scanning', async () => {
    const reader = new FakeReader();
    reader.documents = [storedDocument(1)];
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      reader,
      (reply) => replies.push(reply),
      () => 10,
      () => 'cursor',
      async () => {
        reader.meta = { ...reader.meta, indexStrategy: 'ngram' };
      },
    );

    await host.handle(start('strategy-stale'));

    expect(repliesOfType(replies, 'search.stale')).toHaveLength(1);
    expect(repliesOfType(replies, 'search.page')).toHaveLength(0);
  });
});

it('executes a maximum-length saved legacy query while retaining the same length limit', async () => {
  const reader = new FakeReader();
  const prefix = 'あ'.repeat(8190);
  const text = prefix + '\\"';
  const row = storedDocument(1);
  reader.documents = [{ ...row, document: { ...row.document, subject: prefix + '"' } }];
  const replies: WorkerSearchReply[] = [];
  const host = new SearchWorkerHost(reader, (reply) => replies.push(reply));
  const request = start('legacy-limit');
  await host.handle({
    ...request,
    payload: {
      ...request.payload,
      text,
      structuredQuery: { tokens: [], freeTerms: [prefix + '"'] },
    },
  });
  expect(repliesOfType(replies, 'search.page').at(-1)?.payload).toMatchObject({ total: 1 });
  {
    await host.handle({
      ...request,
      payload: { ...request.payload, text: text + 'a' },
    });
    expect(repliesOfType(replies, 'search.failed').at(-1)?.payload).toMatchObject({
      code: 'query_too_long',
    });
  }
  host.dispose();
});

it('groups all matching mail before pagination and selects a new representative for relevance', async () => {
  const reader = new FakeReader();
  reader.documents = Array.from({ length: 63 }, (_, i) => {
    const row = storedDocument(i + 1);
    const number = Math.floor(i / 3);
    const root = 'id' + number + '@example.invalid';
    const primary = i % 3 === 0;
    return {
      ...row,
      document: {
        ...row.document,
        subject: primary ? 'needle subject' : 'Re: subject',
        threadKey: primary ? 'subj:needle subject' : 'ref:' + root,
        headerMessageId: primary ? '<' + root + '>' : null,
      },
    };
  });
  const replies: WorkerSearchReply[] = [];
  const host = new SearchWorkerHost(
    reader,
    (r) => replies.push(r),
    () => 0,
    () => 'cursor',
    async () => {},
  );
  const request = start('threads');
  await host.handle({
    ...request,
    payload: { ...request.payload, pageSize: 20, groupThreads: true },
  });
  const first = repliesOfType(replies, 'search.page').at(-1)?.payload as SearchPage;
  expect([first.total, first.mailTotal, first.hits.length]).toEqual([21, 63, 20]);
  expect(first.hits[0]?.docId).toBe('doc-63');
  expect(first.hits[0]?.threadMembers?.map((hit) => hit.docId)).toEqual(['doc-61', 'doc-62']);
  await host.handle({
    version: 1,
    type: 'search.next',
    requestId: request.requestId,
    payload: { cursor: first.cursor },
  });
  expect(repliesOfType(replies, 'search.page').at(-1)?.payload).toMatchObject({
    pageIndex: 1,
    total: 21,
    mailTotal: 63,
    hits: [{ docId: 'doc-3' }],
  });
  await host.handle({
    version: 1,
    type: 'search.goto',
    requestId: request.requestId,
    payload: { cursor: first.cursor, pageIndex: 0, sortOrder: 'relevance' },
  });
  const ranked = repliesOfType(replies, 'search.page').at(-1)?.payload as SearchPage;
  expect(ranked.hits[0]?.docId).toBe('doc-61');
  expect(ranked.hits[0]?.threadMembers).toHaveLength(2);
  host.dispose();
});

it('hydrates only matching bodies and joins reply context within the requested folders', async () => {
  const reader = new FakeReader();
  reader.scope = [folder('selected', true), folder('other', true), folder('excluded', false)];
  const row = (n: number, parent: string | null, body: string, folderKey = 'selected') => {
    const base = storedDocument(n, folderKey);
    return {
      ...base,
      document: {
        ...base.document,
        threadKey: parent ? 'ref:root' : 'subj:original',
        headerMessageId: n === 1 ? '<root>' : '<id' + n + '>',
        inReplyTo: parent,
        references: parent ? ['root', ...(parent === 'root' ? [] : [parent])] : [],
      },
      content: {
        ...base.content,
        values: [{ field: 'body' as const, valueId: 'b', literalText: body, normalizedText: body }],
      },
    };
  };
  reader.documents = [
    row(1, null, 'original'),
    row(2, 'root', '> needle'),
    row(3, 'id2', 'my needle'),
    row(4, 'id3', 'other', 'other'),
    row(5, 'root', 'ignored', 'excluded'),
    row(6, 'root', 'https://example.invalid/?tracking=needle'),
    row(7, 'root', 'https://example.invalid/needle'),
  ];
  const getDocuments = vi.fn(async (ids: readonly string[]) =>
    reader.documents.filter((entry) => ids.includes(entry.document.docId)),
  );
  const getThreadContext = vi.fn(async () => reader.documents.map((entry) => entry.document));
  const replies: WorkerSearchReply[] = [];
  const host = new SearchWorkerHost(
    Object.assign(reader, { getDocuments, getThreadContext }),
    (reply) => replies.push(reply),
  );
  const request = start('thread-context');
  await host.handle({
    ...request,
    payload: {
      ...request.payload,
      groupThreads: true,
      mode: 'literal',
      includeSnippets: false,
      filters: { ...EMPTY_FILTERS, folderKeys: ['selected', 'excluded'] },
    },
  });
  const page = repliesOfType(replies, 'search.page').at(-1)?.payload as SearchPage;
  expect([page.total, page.mailTotal]).toEqual([1, 4]);
  expect(getThreadContext).toHaveBeenCalledTimes(1);
  expect(getThreadContext).toHaveBeenCalledWith(
    expect.any(Array),
    ['selected'],
    expect.any(Object),
  );
  expect(getDocuments.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([
    'doc-2',
    'doc-3',
    'doc-6',
    'doc-7',
  ]);
  const lead = page.hits[0];
  expect(lead).toMatchObject({
    docId: 'doc-7',
    threadMatchKind: 'direct',
    threadMatchCount: 4,
    threadDepth: 1,
    threadLeadIndex: 4,
  });
  expect(
    lead?.threadMembers?.map((hit) => [hit.docId, hit.threadMatchKind, hit.threadDepth]),
  ).toEqual([
    ['doc-1', 'context', 0],
    ['doc-2', 'indirect', 1],
    ['doc-3', 'direct', 2],
    ['doc-6', 'indirect', 1],
  ]);
  expect(lead?.threadMembers?.[0]?.snippet).toBe('');
  expect(lead?.threadMembers?.[1]).toMatchObject({
    bodyRegion: 'quote',
    snippetHighlights: [{ startUtf16: 2, endUtf16: 8 }],
  });
  host.dispose();
});

it.each([100, 12])(
  'keeps all thread matches when the reader returns at most %i rows per batch',
  async (limit) => {
    const reader = new FakeReader();
    reader.documents = Array.from({ length: 205 }, (_, i) => {
      const row = storedDocument(i + 1);
      return { ...row, document: { ...row.document, threadKey: 'ref:root' } };
    });
    const getDocuments = vi.fn(async (ids: readonly string[]) =>
      reader.documents.filter((row) => ids.slice(0, limit).includes(row.document.docId)),
    );
    const getThreadContext = vi.fn(async () => []);
    const replies: WorkerSearchReply[] = [];
    const host = new SearchWorkerHost(
      Object.assign(reader, { getDocuments, getThreadContext }),
      (reply) => replies.push(reply),
    );
    const request = start('large-thread');
    await host.handle({ ...request, payload: { ...request.payload, groupThreads: true } });
    const page = repliesOfType(replies, 'search.page').at(-1)?.payload as SearchPage;
    expect([page.total, page.mailTotal, page.hits[0]?.threadMembers?.length]).toEqual([
      1, 205, 204,
    ]);
    expect(getDocuments).toHaveBeenCalledTimes(Math.ceil(205 / limit));
    if (limit === 100)
      expect(getDocuments.mock.calls.map(([ids]) => ids.length)).toEqual([100, 100, 5]);
    expect(getThreadContext).not.toHaveBeenCalled();
    host.dispose();
  },
);

it('reports a dictionary load error for the current request and retries with a different match', async () => {
  const reader = new FakeReader();
  const alpha = storedDocument(1);
  const bravo = storedDocument(2);
  reader.documents = [
    { ...alpha, document: { ...alpha.document, subject: 'PostgreSQL Alpha' } },
    { ...bravo, document: { ...bravo.document, subject: '令和 支払い Bravo' } },
  ];
  const replies: WorkerSearchReply[] = [];
  const host = new SearchWorkerHost(reader, (reply) => replies.push(reply));
  const lookup = (id: string, text: string) => {
    const request = start(id);
    return host.handle({ ...request, payload: { ...request.payload, text } });
  };
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('令和\tレイワ\n支払い\tシハライ\n'));
  try {
    await lookup('alpha', 'Alpha');
    expect(replies.at(-1)).toMatchObject({
      type: 'search.page',
      payload: { total: 1, hits: [{ docId: 'doc-1' }] },
    });
    const text = '読み：れいわ 読み：しはらい';
    await lookup('failed', text);
    expect(replies.at(-1)).toMatchObject({
      requestId: 'failed',
      type: 'search.failed',
      payload: { code: 'reading_dictionary_unavailable' },
    });
    expect(repliesOfType(replies, 'search.page')).toHaveLength(1);
    await lookup('bravo', text);
    expect(replies.at(-1)).toMatchObject({
      requestId: 'bravo',
      type: 'search.page',
      payload: {
        total: 1,
        hits: [{ docId: 'doc-2', matchDetails: [expect.stringContaining('れいわ しはらい')] }],
      },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    host.dispose();
    fetch.mockRestore();
  }
});
