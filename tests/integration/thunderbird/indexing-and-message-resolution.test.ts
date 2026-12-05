import { NORMALIZATION_VERSION } from '../../../src/search/text-normalizer';
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentRecord,
  FolderRecord,
  IndexedTextRecord,
  StoredDocument,
} from '../../../src/domain/models';
import { MAX_BODY_REVALIDATIONS_PER_RUN } from '../../../src/domain/limits';
import type {
  ApiAccount,
  ApiFolder,
  ApiHeader,
  ApiMessageList,
  ThunderbirdApi,
} from '../../../src/thunderbird/api-types';
import { fingerprint, ThunderbirdGateway } from '../../../src/thunderbird/thunderbird-gateway';
import { IndexCoordinator } from '../../../src/services/index-coordinator';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let databaseSequence = 0;

function folder(folderKey: string, isSelected = true): FolderRecord {
  return {
    folderKey,
    accountId: 'account-1',
    accountName: 'Account',
    name: folderKey,
    path: `/${folderKey}`,
    specialUse: [],
    isSelected,
  };
}

function header(
  id: number,
  options: { folderKey?: string; subject?: string; messageId?: string; headersOnly?: boolean } = {},
): ApiHeader {
  const folderKey = options.folderKey ?? 'folder-a';
  return {
    id,
    folder: { id: folderKey, accountId: 'account-1', path: `/${folderKey}`, name: folderKey },
    date: new Date('2026-09-01T12:00:00Z'),
    author: 'Sender <sender@example.test>',
    recipients: [],
    subject: options.subject ?? `Subject ${id}`,
    headerMessageId: options.messageId ?? `<message-${id}@example.test>`,
    size: 100,
    read: false,
    flagged: false,
    ...(options.headersOnly === undefined ? {} : { headersOnly: options.headersOnly }),
  };
}

interface MessengerOptions {
  readonly listedHeaders?: readonly ApiHeader[];
  readonly getOverrides?: ReadonlyMap<number, ApiHeader>;
  readonly accountsList?: () => Promise<readonly ApiAccount[]>;
  readonly fullMessage?: (messageId: number) => Promise<{ contentType: string; body?: string }>;
  readonly listPage?: () => Promise<ApiMessageList>;
  readonly continuePage?: (listId: string) => Promise<ApiMessageList>;
}

function fakeMessenger(options: MessengerOptions = {}) {
  const listedHeaders = options.listedHeaders ?? [];
  const currentById = new Map(listedHeaders.map((item) => [item.id, item]));
  for (const [id, current] of options.getOverrides ?? []) currentById.set(id, current);
  const api = {
    accounts: {
      list: vi.fn(async () => options.accountsList?.() ?? Promise.resolve([])),
    },
    messages: {
      list: vi.fn(
        async () => options.listPage?.() ?? Promise.resolve({ id: null, messages: listedHeaders }),
      ),
      continueList: vi.fn(
        async (listId: string) =>
          options.continuePage?.(listId) ?? Promise.resolve({ id: null, messages: [] }),
      ),
      abortList: vi.fn(async () => undefined),
      get: vi.fn(async (messageId: number) => {
        const current = currentById.get(messageId);
        if (!current) throw new Error('message_missing');
        return current;
      }),
      getFull: vi.fn(
        async (messageId: number) =>
          options.fullMessage?.(messageId) ??
          Promise.resolve({ contentType: 'text/plain', body: 'body text' }),
      ),
      onNewMailReceived: { addListener: vi.fn() },
      onMoved: { addListener: vi.fn() },
      onCopied: { addListener: vi.fn() },
      onDeleted: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    },
    alarms: { create: vi.fn(), clear: vi.fn() },
    messengerUtilities: {
      parseMailboxString: vi.fn(async () => []),
    },
    messageDisplay: { open: vi.fn(async () => undefined) },
  } as unknown as ThunderbirdApi;
  vi.stubGlobal('messenger', api);
  return api;
}

async function createIndex() {
  databaseSequence += 1;
  const name = `integration-test-${databaseSequence}`;
  const db = await new IndexDatabase(name).open();
  return {
    name,
    db,
    writer: new IndexMutationWriter(db),
    reader: new IndexedDbIndexReader(db),
    async close() {
      db.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error('delete_failed'));
        request.onblocked = () => reject(new Error('delete_blocked'));
      });
    },
  };
}

function oldStoredDocument(overrides: Partial<DocumentRecord> = {}): StoredDocument {
  const document: DocumentRecord = {
    docId: 'existing-doc',
    docNo: 1,
    folderKey: 'folder-a',
    version: 1,
    headerMessageId: '<deleted@example.test>',
    sentAtMs: 1,
    subject: 'Deleted mail',
    fromValues: [],
    toValues: [],
    sizeBytes: 1,
    isRead: false,
    isFlagged: false,
    hasAttachments: false,
    headerFingerprint: 'deleted-fingerprint',
    ...overrides,
  };
  const content: IndexedTextRecord = {
    generation: 1,
    docNo: document.docNo,
    normalizationVersion: 1,
    extractionVersion: 1,
    values: [
      { field: 'body', valueId: 'body:1', literalText: 'old body', normalizedText: 'old body' },
    ],
    bodyState: { kind: 'ready', indexedAtMs: 1 },
    bodyFingerprint: null,
  };
  return { document, content };
}

async function waitForCompletedScan(reader: IndexedDbIndexReader): Promise<void> {
  await vi.waitFor(
    async () => {
      expect((await reader.readMeta()).lastCheckedAtMs).not.toBeNull();
    },
    { timeout: 3000, interval: 10 },
  );
}

async function removeDocumentSyncState(db: IDBDatabase, docId: string): Promise<void> {
  const tx = db.transaction('documents', 'readwrite');
  const store = tx.objectStore('documents');
  const raw = await new Promise<unknown>((resolve, reject) => {
    const request = store.get(docId);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('document_read_failed'));
  });
  if (raw && typeof raw === 'object') {
    const document = { ...(raw as Record<string, unknown>) };
    delete document.syncState;
    store.put(document);
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('document_write_failed'));
    tx.onabort = () => reject(tx.error ?? new Error('document_write_aborted'));
  });
}

function spyDocumentContentReads(): { readonly count: () => number; readonly restore: () => void } {
  let reads = 0;
  const original = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey) {
    if (this.name === 'documentContents') reads++;
    return original.call(this, key);
  };
  return { count: () => reads, restore: () => (IDBObjectStore.prototype.get = original) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('IndexCoordinator with Thunderbird API and IndexedDB', () => {
  it('allocates new docNos from one metadata read per API page and preserves existing identities', async () => {
    const index = await createIndex();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    const cached = header(101);
    const changed = { ...header(102), flagged: true };
    const metaReads = vi.spyOn(index.reader, 'readMeta');
    const visited = vi.spyOn(index.reader, 'iterateHeaders');
    let finished!: () => void;
    const scanFinished = new Promise<void>((resolve) => (finished = resolve));
    const writeMeta = index.writer.updateMeta.bind(index.writer);
    vi.spyOn(index.writer, 'updateMeta').mockImplementation(async (patch) => {
      await writeMeta(patch);
      if (patch.isRunning === false) finished();
    });
    const api = fakeMessenger({
      listPage: async () => {
        metaReads.mockClear();
        return { id: 'next', messages: [cached, header(1), header(2)] };
      },
      continuePage: async () => {
        // Another folder receives a document before Thunderbird returns the second page.
        await index.writer.upsert(
          oldStoredDocument({ folderKey: 'folder-b', docId: 'between-pages', docNo: 50 }),
        );
        return { id: null, messages: [changed, header(3)] };
      },
    });
    try {
      await index.writer.replaceScope([folder('folder-a'), folder('folder-b')], 'headers');
      const gateway = new ThunderbirdGateway();
      for (const [i, old] of [cached, changed].entries()) {
        const fingerprint = await gateway.headerFingerprint(old);
        await index.writer.upsert(
          oldStoredDocument({
            docId: 'cached-' + i,
            docNo: 10 + i,
            headerFingerprint: fingerprint,
          }),
        );
      }
      coordinator.start(['folder-a']);
      await scanFinished;
      expect(metaReads).toHaveBeenCalledTimes(2);
      expect(visited.mock.calls).toEqual([['folder-a']]);
      expect(api.messages.getFull).not.toHaveBeenCalled();
      const rows = (await readAll(index.reader)).map((item) => item.document);
      expect(rows.map((row) => row.docNo).sort((a, b) => a - b)).toEqual([10, 11, 12, 13, 50, 51]);
      expect(rows.find((row) => row.docId === 'cached-1')).toMatchObject({
        docNo: 11,
        isFlagged: true,
      });
      expect((await index.reader.readMeta()).nextDocNo).toBe(52);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('scans only folders containing excluded documents during scope replacement', async () => {
    const index = await createIndex();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    const visited = vi.spyOn(index.reader, 'iterateHeaders');
    fakeMessenger();
    try {
      await index.writer.replaceScope([folder('keep'), folder('drop'), folder('empty')], 'headers');
      await index.writer.upsert(
        oldStoredDocument({ folderKey: 'drop', docId: 'removed', docNo: 1 }),
      );
      await coordinator.replaceScope([
        folder('keep'),
        folder('drop', false),
        folder('empty', false),
      ]);
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(visited.mock.calls).toEqual([['drop'], ['keep']]);
      expect(await index.reader.getDocument('removed')).toBeUndefined();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('preserves a reselected folder if scope changes between reading excluded IDs and deleting them', async () => {
    const index = await createIndex();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    fakeMessenger();
    try {
      await index.writer.replaceScope([folder('folder-a', false)], 'headers');
      await index.writer.upsert(oldStoredDocument());
      const remove = index.writer.remove.bind(index.writer);
      const deletion = vi
        .spyOn(index.writer, 'remove')
        .mockImplementationOnce(async (ids, revision) => {
          await index.writer.replaceScope([folder('folder-a')]);
          await remove(ids, revision);
        });
      coordinator.start(['folder-a']);
      await vi.waitFor(
        async () => {
          expect(deletion).toHaveBeenCalledOnce();
          expect((await index.reader.readMeta()).isRunning).toBe(false);
        },
        { timeout: 3000, interval: 10 },
      );
      await coordinator.stop();
      expect(deletion).toHaveBeenCalledOnce();
      expect(await index.reader.getDocument('existing-doc')).toBeDefined();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('stops at the next page after scope changes and leaves unmatched records intact', async () => {
    const index = await createIndex();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    fakeMessenger({
      listPage: async () => ({ id: 'next', messages: [header(1)] }),
      continuePage: async () => {
        await index.writer.replaceScope([folder('folder-a', false)]);
        return { id: null, messages: [header(2)] };
      },
    });
    try {
      await index.writer.replaceScope([folder('folder-a')], 'headers');
      await index.writer.upsert(oldStoredDocument());
      const update = vi.spyOn(index.writer, 'updateMeta');
      coordinator.start();
      await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ isRunning: false }));
      await coordinator.stop();
      const rows = (await readAll(index.reader)).map((item) => item.document);
      expect(rows.map((row) => row.subject).sort()).toEqual(['Deleted mail', 'Subject 1']);
      expect((await index.reader.readMeta()).lastCheckedAtMs).toBeNull();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('rechecks a legacy empty body after restart while preserving a confirmed empty message', async () => {
    const index = await createIndex();
    const h = header(42);
    const api = fakeMessenger({
      listedHeaders: [h],
      fullMessage: async () => ({ contentType: 'text/plain', body: '' }),
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      const item = oldStoredDocument({
        headerFingerprint: await new ThunderbirdGateway().headerFingerprint(h),
      });
      await index.writer.upsert({
        ...item,
        content: {
          ...item.content,
          values: [],
          bodyState: { kind: 'ready', indexedAtMs: Date.now() },
          bodyFingerprint: await fingerprint(
            JSON.stringify({
              bodyTexts: [''],
              attachmentNames: [],
              hasAttachments: false,
              isEncrypted: false,
            }),
          ),
        },
      });
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect((await index.reader.getDocument(item.document.docId))?.content.emptyBodyChecked).toBe(
        true,
      );
      expect(api.messages.getFull).toHaveBeenCalledTimes(2);
      await index.writer.updateMeta({ lastCheckedAtMs: null });
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(api.messages.getFull).toHaveBeenCalledTimes(2);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('never fetches MIME in headers mode and fills existing headers after expanding it', async () => {
    const index = await createIndex();
    const api = fakeMessenger({ listedHeaders: [header(42)] });
    const c = new IndexCoordinator(index.reader, index.writer);
    try {
      await c.replaceScope([folder('folder-a')], 'headers');
      await waitForCompletedScan(index.reader);
      await c.stop();
      expect(api.messages.getFull).not.toHaveBeenCalled();
      expect(await index.reader.status()).toMatchObject({ documentCount: 1, readyCount: 0 });
      await c.replaceScope([folder('folder-a')], 'body');
      await vi.waitFor(async () => expect((await index.reader.status()).readyCount).toBe(1));
      expect(api.messages.getFull).toHaveBeenCalledTimes(1);
    } finally {
      await c.stop();
      await index.close();
    }
  });

  it('collects text first and automatically builds a complete ngram index', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger({ listedHeaders: [header(42)] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      expect((await index.reader.readMeta()).indexStrategy).toBe('text');
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(await index.reader.readMeta()).toMatchObject({
        indexStrategy: 'ngram',
        postingsComplete: true,
        postingsNormalizationVersion: NORMALIZATION_VERSION,
      });
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(1);
      expect((await readAll(index.reader)).length).toBe(1);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it.each(['text', 'incomplete', 'rebuild'] as const)(
    'builds cached %s postings before waiting for Thunderbird enumeration',
    async (state) => {
      const index = await createIndex();
      let releaseEnumeration!: () => void;
      const enumeration = new Promise<void>((resolve) => (releaseEnumeration = resolve));
      const messenger = fakeMessenger({
        listPage: async () => {
          await enumeration;
          return { id: null, messages: [] };
        },
      });
      const coordinator = new IndexCoordinator(index.reader, index.writer);
      try {
        await index.writer.replaceScope([folder('folder-a')]);
        await index.writer.upsert(oldStoredDocument());
        if (state !== 'text') await index.writer.setIndexStrategy('ngram');
        if (state === 'rebuild') {
          await index.writer.rebuildPostings();
          await index.writer.beginPostingsRebuild();
        }
        coordinator.start();
        await vi.waitFor(
          async () => {
            expect(await index.reader.readMeta()).toMatchObject({
              indexStrategy: 'ngram',
              postingsComplete: true,
              postingsBuild: null,
              postingsNormalizationVersion: NORMALIZATION_VERSION,
            });
            expect(messenger.messages.list).toHaveBeenCalledTimes(1);
          },
          { timeout: 1000, interval: 10 },
        );
        expect(messenger.messages.getFull).not.toHaveBeenCalled();
        expect(await index.reader.status()).toMatchObject({
          isNgramReady: true,
          phase: 'fetching',
        });
        expect((await index.reader.readMeta()).lastCheckedAtMs).toBeNull();
        expect(await index.reader.getDocument('existing-doc')).toBeDefined();
        releaseEnumeration();
        await waitForCompletedScan(index.reader);
      } finally {
        releaseEnumeration();
        await coordinator.stop();
        await index.close();
      }
    },
  );

  it('keeps automatic cached indexing paused until explicitly resumed', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(oldStoredDocument());
      await index.writer.setPaused(true);
      const readMeta = vi.spyOn(index.reader, 'readMeta');
      coordinator.start();
      await vi.waitFor(() => expect(readMeta).toHaveBeenCalled());
      await coordinator.stop();
      expect(await index.reader.readMeta()).toMatchObject({
        isPaused: true,
        indexStrategy: 'text',
        postingsComplete: false,
      });
      expect(messenger.messages.list).not.toHaveBeenCalled();
      await index.writer.setPaused(false);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      expect(await index.reader.readMeta()).toMatchObject({
        isPaused: false,
        indexStrategy: 'ngram',
        postingsComplete: true,
      });
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('rebuilds cached postings without enumerating folders or fetching message bodies', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(oldStoredDocument());
      await index.writer.setIndexStrategy('ngram');
      await index.writer.rebuildPostings();
      const before = await index.reader.readMeta();
      await index.writer.beginPostingsRebuild();
      coordinator.start([]);
      await vi.waitFor(async () =>
        expect((await index.reader.readMeta()).postingsBuild).toBeNull(),
      );
      await coordinator.stop();
      expect(messenger.messages.list).not.toHaveBeenCalled();
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
      const after = await index.reader.readMeta();
      expect(after.generation).toBe(before.generation);
      expect(after.lastCheckedAtMs).toBe(before.lastCheckedAtMs);
      expect(after.postingsGeneration).not.toBe(before.postingsGeneration);
      expect(await index.reader.getDocument('existing-doc')).toBeDefined();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not enumerate or fetch when there are no selected folders', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([]);
      const updateMeta = vi.spyOn(index.writer, 'updateMeta');
      coordinator.start();
      await vi.waitFor(
        () => {
          expect(updateMeta).toHaveBeenCalledWith({ isRunning: false });
        },
        { timeout: 3000, interval: 10 },
      );
      await coordinator.stop();
      expect(messenger.messages.list).not.toHaveBeenCalled();
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('uses a current sync summary without reading documentContents or fetching the body', async () => {
    const index = await createIndex();
    const listed = header(42);
    const messenger = fakeMessenger({ listedHeaders: [listed] });
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'summary-doc',
      headerMessageId: listed.headerMessageId ?? null,
      subject: listed.subject,
      sentAtMs: listed.date?.getTime() ?? null,
      sizeBytes: listed.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(listed),
    });
    const reads = spyDocumentContentReads();
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert({
        document: saved.document,
        content: { ...saved.content, bodyState: { kind: 'ready', indexedAtMs: Date.now() } },
      });
      await index.writer.setIndexStrategy('ngram');
      await index.writer.rebuildPostings();
      reads.restore();
      const scanReads = spyDocumentContentReads();
      coordinator.start(['folder-a']);
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      scanReads.restore();
      expect(scanReads.count()).toBe(0);
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
      // 状態確認の本文読取りは計測後に行う。
      expect((await index.reader.getDocument('summary-doc'))?.content.bodyState.kind).toBe('ready');
    } finally {
      reads.restore();
      await coordinator.stop();
      await index.close();
    }
  });

  it('backfills a legacy summary once and avoids documentContents on the next scan', async () => {
    const index = await createIndex();
    const listed = header(43);
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'legacy-summary-doc',
      headerMessageId: listed.headerMessageId ?? null,
      subject: listed.subject,
      sentAtMs: listed.date?.getTime() ?? null,
      sizeBytes: listed.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(listed),
    });
    const messenger = fakeMessenger({ listedHeaders: [listed] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert({
        document: saved.document,
        content: { ...saved.content, bodyState: { kind: 'ready', indexedAtMs: Date.now() } },
      });
      await removeDocumentSyncState(index.db, 'legacy-summary-doc');

      const firstReads = spyDocumentContentReads();
      coordinator.start(['folder-a']);
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const firstCount = firstReads.count();
      firstReads.restore();

      const secondReads = spyDocumentContentReads();
      coordinator.start(['folder-a']);
      await vi.waitFor(() => expect(messenger.messages.list).toHaveBeenCalledTimes(2), {
        timeout: 3000,
        interval: 10,
      });
      await coordinator.stop();
      const secondCount = secondReads.count();
      secondReads.restore();

      expect(firstCount).toBeGreaterThanOrEqual(1);
      expect(secondCount).toBe(0);
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not fetch mail while indexing is paused', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger({ listedHeaders: [header(1)] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    let finished!: () => void;
    const finishedPromise = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const updateMeta = index.writer.updateMeta.bind(index.writer);
    vi.spyOn(index.writer, 'updateMeta').mockImplementation(async (patch) => {
      await updateMeta(patch);
      if (patch.isRunning === false) finished();
    });
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.setPaused(true);
      coordinator.start();
      await finishedPromise;
      expect(messenger.messages.list).not.toHaveBeenCalled();
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('marks headers-only mail unavailable without fetching its body', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger({ listedHeaders: [header(41, { headersOnly: true })] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const [item] = await readAll(index.reader);
      expect(item?.content.bodyState.kind).toBe('unavailable');
      const [retry] = await index.reader.readJobs();
      expect(retry).toMatchObject({ state: 'retry_wait', attempts: 1 });
      expect(retry).not.toHaveProperty('ephemeral');
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('records missing and offline folders without blocking successful folders, and stops work after deselection', async () => {
    const index = await createIndex();
    const api = fakeMessenger();
    vi.mocked(api.messages.list).mockImplementation(async (key) => {
      if (key === 'missing') throw new Error('Folder not found');
      if (key === 'offline') throw new Error('offline');
      return { id: null, messages: [] };
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('missing'), folder('offline'), folder('working')]);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const result = await index.reader.readMeta();
      expect(result.lastErrorCode).toBe('folder_scan_failed');
      expect(result.failedFolders?.map((f) => [f.folderName, f.code])).toEqual([
        ['missing', 'folder_missing'],
        ['offline', 'folder_scan_failed'],
      ]);
      vi.mocked(api.messages.list).mockClear();
      await coordinator.replaceScope([]);
      expect(await index.reader.readMeta()).toMatchObject({
        isRunning: false,
        isPaused: false,
        lastErrorCode: null,
        failedFolders: [],
      });
      expect(api.messages.list).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('indexes notified mail before continuing an active folder scan without duplicating the later API listing', async () => {
    const index = await createIndex();
    const incoming = header(32);
    let releaseFirst!: () => void, releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const api = fakeMessenger({
      listedHeaders: [header(31), incoming],
      listPage: async () => {
        await first;
        return { id: 'next', messages: [header(31)] };
      },
      continuePage: async () => {
        await second;
        return { id: null, messages: [incoming] };
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await vi.waitFor(() => expect(api.messages.list).toHaveBeenCalled());
      coordinator.start(['folder-a'], true, true, [incoming, incoming]);
      releaseFirst();
      await vi.waitFor(() => expect(api.messages.continueList).toHaveBeenCalled());
      const queued = (await readAll(index.reader)).find(
        (row) => row.document.headerMessageId === incoming.headerMessageId,
      );
      expect(queued?.content.bodyState.kind).toBe('ready');
      releaseSecond();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect((await readAll(index.reader)).map((row) => row.document.docNo).sort()).toEqual([1, 2]);
    } finally {
      releaseFirst();
      releaseSecond();
      await coordinator.stop();
      await index.close();
    }
  });

  it('removes missing documents only after a complete scan', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger({ listedHeaders: [header(51)] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(oldStoredDocument());
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(await index.reader.getDocument('existing-doc')).toBeUndefined();
      expect((await readAll(index.reader)).map((item) => item.document.headerMessageId)).toEqual([
        '<message-51@example.test>',
      ]);
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(1);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('preserves old documents if a later message-list page fails', async () => {
    const index = await createIndex();
    const current = header(61);
    fakeMessenger({
      listedHeaders: [current],
      listPage: async () => ({ id: 'list-1', messages: [current] }),
      continuePage: async () => {
        throw new Error('network_failure');
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(oldStoredDocument());
      coordinator.start();
      await vi.waitFor(
        async () =>
          expect((await index.reader.readMeta()).lastErrorCode).toBe('folder_scan_failed'),
        { timeout: 3000, interval: 10 },
      );
      await coordinator.stop();
      expect((await index.reader.getDocument('existing-doc'))?.document.subject).toBe(
        'Deleted mail',
      );
      expect(messenger.messages.abortList).toHaveBeenCalledWith('list-1');
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('keeps two messages with the same Message-ID as separate documents and never stores API IDs', async () => {
    const index = await createIndex();
    const first = header(987654321, {
      subject: 'First copy',
      messageId: '<duplicate@example.test>',
    });
    const second = header(987654322, {
      subject: 'Second copy',
      messageId: '<duplicate@example.test>',
    });
    fakeMessenger({ listedHeaders: [first, second] });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const items = await readAll(index.reader);
      expect(items).toHaveLength(2);
      expect(items.map((item) => item.document.headerMessageId)).toEqual([
        '<duplicate@example.test>',
        '<duplicate@example.test>',
      ]);
      for (const item of items) {
        expect(item.document).not.toHaveProperty('apiId');
        expect(item.document).not.toHaveProperty('sessionMessageId');
      }
      expect(JSON.stringify(items)).not.toContain('987654321');
      expect(JSON.stringify(items)).not.toContain('987654322');
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not commit a body returned after indexing has been stopped', async () => {
    const index = await createIndex();
    let resolveFull!: (mime: { contentType: string; body: string }) => void;
    const full = new Promise<{ contentType: string; body: string }>((resolve) => {
      resolveFull = resolve;
    });
    const messenger = fakeMessenger({ listedHeaders: [header(71)], fullMessage: async () => full });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(oldStoredDocument());
      coordinator.start();
      await vi.waitFor(() => expect(messenger.messages.getFull).toHaveBeenCalledTimes(1), {
        timeout: 3000,
        interval: 10,
      });
      const stopped = coordinator.stop();
      resolveFull({ contentType: 'text/plain', body: 'late body text' });
      await stopped;
      const item = (await readAll(index.reader)).find(
        ({ document }) => document.headerMessageId === '<message-71@example.test>',
      );
      expect(item?.content.bodyState.kind).toBe('pending');
      expect(item?.content.values.some((value) => value.literalText === 'late body text')).toBe(
        false,
      );
      expect((await index.reader.getDocument('existing-doc'))?.document.subject).toBe(
        'Deleted mail',
      );
    } finally {
      resolveFull({ contentType: 'text/plain', body: 'late body text' });
      await coordinator.stop();
      await index.close();
    }
  });

  it('migrates selected parent and child folders without changing document identities', async () => {
    const index = await createIndex();
    const root: ApiFolder = {
      id: 'root',
      accountId: 'account-1',
      path: '/',
      name: 'Account',
      subFolders: [
        {
          id: 'new-parent',
          accountId: 'account-1',
          path: '/Renamed',
          name: 'Renamed',
          subFolders: [
            { id: 'new-child', accountId: 'account-1', path: '/Renamed/Child', name: 'Child' },
          ],
        },
        { id: 'other', accountId: 'account-1', path: '/Other', name: 'Other' },
      ],
    };
    const messenger = fakeMessenger({
      accountsList: async () => [
        { id: 'account-1', name: 'Account', type: 'imap', rootFolder: root },
      ],
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([
        { ...folder('old-parent'), path: '/Old' },
        { ...folder('old-child'), path: '/Old/Child' },
        folder('other'),
      ]);
      await index.writer.setIndexStrategy('ngram');
      await index.writer.setPaused(true);
      const parentDoc = oldStoredDocument({
        docId: 'parent-doc',
        docNo: 1,
        folderKey: 'old-parent',
        subject: 'parent',
      });
      const childDoc = oldStoredDocument({
        docId: 'child-doc',
        docNo: 2,
        folderKey: 'old-child',
        subject: 'child',
      });
      const otherDoc = oldStoredDocument({
        docId: 'other-doc',
        docNo: 3,
        folderKey: 'other',
        subject: 'other',
      });
      await index.writer.upsert(parentDoc);
      await index.writer.upsert(childDoc);
      await index.writer.upsert(otherDoc);
      await index.writer.rebuildPostings();
      expect((await index.reader.readMeta()).postingsComplete).toBe(true);

      await coordinator.migrateFolder(
        { id: 'old-parent', accountId: 'account-1', path: '/Old', name: 'Old' },
        { id: 'new-parent', accountId: 'account-1', path: '/Renamed', name: 'Renamed' },
      );

      expect((await index.reader.getDocument('parent-doc'))?.document).toMatchObject({
        docId: 'parent-doc',
        docNo: 1,
        folderKey: 'new-parent',
        version: 2,
      });
      expect((await index.reader.getDocument('child-doc'))?.document).toMatchObject({
        docId: 'child-doc',
        docNo: 2,
        folderKey: 'new-child',
        version: 2,
      });
      expect((await index.reader.getDocument('child-doc'))?.content.values[0]?.literalText).toBe(
        'old body',
      );
      expect((await index.reader.getDocument('other-doc'))?.document.folderKey).toBe('other');
      expect(
        (await index.reader.readScope())
          .filter((item) => item.isSelected)
          .map((item) => item.folderKey)
          .sort(),
      ).toEqual(['new-child', 'new-parent', 'other']);
      const parsed = parseSearchQuery('old body');
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        const postingIds: string[] = [];
        for await (const batch of index.reader.iterateCandidates(parsed.value, 'normalized')) {
          postingIds.push(...batch.map((item) => item.document.docId));
        }
        expect(postingIds.sort()).toEqual(['child-doc', 'other-doc', 'parent-doc']);
      }
      expect((await index.reader.status()).documentCount).toBe(3);
      expect((await index.reader.readMeta()).isPaused).toBe(true);
      expect(messenger.messages.list).not.toHaveBeenCalled();
      expect((await readAll(index.reader)).map((item) => item.document.docId).sort()).toEqual([
        'child-doc',
        'other-doc',
        'parent-doc',
      ]);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('removes documents from a deleted folder while preserving unrelated scope and pause state', async () => {
    const index = await createIndex();
    const root: ApiFolder = {
      id: 'root',
      accountId: 'account-1',
      path: '/',
      name: 'Account',
      subFolders: [{ id: 'other', accountId: 'account-1', path: '/Other', name: 'Other' }],
    };
    const messenger = fakeMessenger({
      accountsList: async () => [
        { id: 'account-1', name: 'Account', type: 'imap', rootFolder: root },
      ],
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([
        { ...folder('deleted'), path: '/Deleted' },
        folder('other'),
      ]);
      await index.writer.setPaused(true);
      await index.writer.upsert(
        oldStoredDocument({ docId: 'deleted-doc', docNo: 1, folderKey: 'deleted' }),
      );
      await index.writer.upsert(
        oldStoredDocument({ docId: 'other-doc', docNo: 2, folderKey: 'other' }),
      );

      await coordinator.migrateFolder({
        id: 'deleted',
        accountId: 'account-1',
        path: '/Deleted',
        name: 'Deleted',
      });

      expect(await index.reader.getDocument('deleted-doc')).toBeUndefined();
      expect((await index.reader.getDocument('other-doc'))?.document.folderKey).toBe('other');
      expect((await index.reader.readScope()).map((item) => item.folderKey)).toEqual(['other']);
      expect((await index.reader.status()).documentCount).toBe(1);
      expect((await index.reader.readMeta()).isPaused).toBe(true);
      expect(messenger.messages.list).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });
  it('fetches at most two bodies concurrently and preserves docNo allocation', async () => {
    const index = await createIndex();
    const messages = [header(101), header(102), header(103)];
    const claim = vi.spyOn(index.writer, 'claimBodyJob');
    const releases: Array<() => void> = [];
    let calls = 0;
    const messenger = fakeMessenger({
      listedHeaders: messages,
      fullMessage: async () => {
        calls++;
        await new Promise<void>((resolve) => releases.push(resolve));
        return { contentType: 'text/plain', body: 'body' };
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await vi.waitFor(() => expect(calls).toBe(2));
      // The periodic rescan does not signal a change in any message.
      coordinator.start(undefined, false);
      releases.shift()?.();
      releases.shift()?.();
      await vi.waitFor(() => expect(calls).toBe(3));
      releases.shift()?.();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect((await readAll(index.reader)).map((item) => item.document.docNo).sort()).toEqual([
        1, 2, 3,
      ]);
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(3);
      expect(claim).not.toHaveBeenCalled();
      expect(messenger.messages.get).not.toHaveBeenCalled();
    } finally {
      releases.forEach((release) => release());
      await coordinator.stop();
      await index.close();
    }
  });

  it('discards a body when stop occurs during revalidation', async () => {
    const index = await createIndex();
    const listed = header(104);
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const messenger = fakeMessenger({
      listedHeaders: [listed],
      fullMessage: async () => {
        await bodyGate;
        return { contentType: 'text/plain', body: 'pending' };
      },
    });
    let releaseGet!: () => void;
    const getGate = new Promise<void>((resolve) => (releaseGet = resolve));
    vi.mocked(messenger.messages.get).mockImplementation(async () => {
      await getGate;
      return listed;
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await vi.waitFor(() => expect(messenger.messages.getFull).toHaveBeenCalled());
      coordinator.noteFolderChange();
      releaseBody();
      await vi.waitFor(() => expect(messenger.messages.get).toHaveBeenCalled());
      const stopped = coordinator.stop();
      releaseGet();
      await stopped;
      const [item] = await readAll(index.reader);
      expect(item?.content.bodyState.kind).toBe('pending');
    } finally {
      releaseBody();
      releaseGet();
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not report a successful scan when body commit fails', async () => {
    const index = await createIndex();
    fakeMessenger({ listedHeaders: [header(105)] });
    const commit = vi
      .spyOn(index.writer, 'commitBodyJobs')
      .mockRejectedValue(new Error('storage_commit_failed'));
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      coordinator.start();
      await vi.waitFor(async () =>
        expect((await index.reader.readMeta()).nextRetryAtMs).toBeGreaterThan(Date.now()),
      );
      const meta = await index.reader.readMeta();
      expect(commit).toHaveBeenCalled();
      expect(meta.lastErrorCode).not.toBeNull();
      expect(meta.lastCheckedAtMs).toBeNull();
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('keeps a ready cache and records retry_wait after a revalidation fetch failure', async () => {
    const index = await createIndex();
    const listed = header(107);
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'retry-doc',
      headerMessageId: listed.headerMessageId ?? null,
      subject: listed.subject,
      sentAtMs: listed.date?.getTime() ?? null,
      sizeBytes: listed.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(listed),
    });
    const messenger = fakeMessenger({
      listedHeaders: [listed],
      fullMessage: async () => {
        throw new Error('offline');
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(saved);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const item = await index.reader.getDocument('retry-doc');
      expect(item?.content.bodyState.kind).toBe('ready');
      expect(item?.content.verificationState?.kind).toBe('failed');
      expect(item?.content.values.some((value) => value.literalText === 'old body')).toBe(true);
      expect((await index.reader.readJobs()).map((job) => job.state)).toContain('retry_wait');
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(1);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('refreshes a retry job version after flags change before reclaiming it', async () => {
    const index = await createIndex();
    const first = header(108);
    let fail = true;
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'flags-retry-doc',
      headerMessageId: first.headerMessageId ?? null,
      subject: first.subject,
      sentAtMs: first.date?.getTime() ?? null,
      sizeBytes: first.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(first),
    });
    const messenger = fakeMessenger({
      listedHeaders: [first],
      fullMessage: async () => {
        if (fail) throw new Error('offline');
        return { contentType: 'text/plain', body: 'new body' };
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(saved);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      const failed = (await index.reader.readJobs())[0];
      expect(failed?.state).toBe('retry_wait');
      const changed = { ...first, flagged: true };
      vi.mocked(messenger.messages.list).mockResolvedValue({ id: null, messages: [changed] });
      fail = false;
      await index.writer.resetBodyRetries(0);
      coordinator.start();
      // getFullの呼出しと保存完了は別。stopでコミット前のジョブを取り消さない。
      await vi.waitFor(
        async () => {
          expect(messenger.messages.getFull).toHaveBeenCalledTimes(2);
          expect(await index.reader.readJobs()).toHaveLength(0);
        },
        { timeout: 3000, interval: 10 },
      );
      await coordinator.stop();
      const current = await index.reader.getDocument('flags-retry-doc');
      expect(current?.document.isFlagged).toBe(true);
      const jobs = await index.reader.readJobs();
      expect(jobs).toHaveLength(0);
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(2);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('upgrades a recently indexed attachment from version 1 without a full rebuild', async () => {
    const index = await createIndex();
    const item = header(291);
    const saved = oldStoredDocument({
      docId: 'legacy-file',
      hasAttachments: true,
      headerMessageId: item.headerMessageId ?? null,
      subject: item.subject,
      sentAtMs: item.date?.getTime() ?? null,
      sizeBytes: item.size ?? null,
      headerFingerprint: await new ThunderbirdGateway().headerFingerprint(item),
    });
    const api = fakeMessenger({
      listedHeaders: [item],
      fullMessage: async () => ({
        contentType: 'multipart/mixed',
        parts: [
          { contentType: 'text/plain', body: 'mail body' },
          {
            contentType: 'text/plain',
            name: 'notes.txt',
            contentDisposition: 'attachment',
            partName: '1.2',
          },
        ],
      }),
    });
    Object.assign(api.messages, {
      getAttachmentFile: vi.fn(async () => new Blob(['legacy content'])),
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert({
        ...saved,
        content: { ...saved.content, bodyState: { kind: 'ready', indexedAtMs: Date.now() } },
      });
      coordinator.start();
      await waitForCompletedScan(index.reader);
      const updated = await index.reader.getDocument('legacy-file');
      expect(updated?.content.extractionVersion).toBe(2);
      expect(updated?.content.values.find((v) => v.field === 'file')).toMatchObject({
        sourceName: 'notes.txt',
        literalText: 'legacy content',
      });
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('fetches a pending body before an older ready revalidation', async () => {
    const index = await createIndex();
    const old = header(109);
    const pending = header(110);
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'ready-first-doc',
      headerMessageId: old.headerMessageId ?? null,
      subject: old.subject,
      sentAtMs: old.date?.getTime() ?? null,
      sizeBytes: old.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(old),
    });
    const calls: number[] = [];
    fakeMessenger({
      listedHeaders: [old, pending],
      fullMessage: async (id) => {
        calls.push(id);
        return { contentType: 'text/plain', body: `body-${id}` };
      },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a')]);
      await index.writer.upsert(saved);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(calls[0]).toBe(pending.id);
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('shares the normal revalidation budget across two folders', async () => {
    const index = await createIndex();
    const first = Array.from({ length: MAX_BODY_REVALIDATIONS_PER_RUN }, (_, i) =>
      header(120 + i, { folderKey: i % 2 === 0 ? 'folder-a' : 'folder-b' }),
    );
    const gateway = new ThunderbirdGateway();
    for (let i = 0; i < first.length; i++) {
      const item = first[i];
      if (!item) throw new Error('test_header_missing');
      await index.writer.upsert(
        oldStoredDocument({
          docId: `recheck-${i}`,
          docNo: i + 1,
          folderKey: item.folder?.id ?? 'folder-a',
          headerMessageId: item.headerMessageId ?? null,
          subject: item.subject,
          sentAtMs: item.date?.getTime() ?? null,
          sizeBytes: item.size ?? null,
          headerFingerprint: await gateway.headerFingerprint(item),
        }),
      );
    }
    const messenger = fakeMessenger({ listedHeaders: first });
    vi.mocked(messenger.messages.list).mockImplementation(async (folderId) => ({
      id: null,
      messages: first.filter((item) => item.folder?.id === folderId),
    }));
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a'), folder('folder-b')]);
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(vi.mocked(messenger.messages.getFull)).toHaveBeenCalledTimes(
        MAX_BODY_REVALIDATIONS_PER_RUN,
      );
      const fetchedFolders = new Set(
        [...vi.mocked(messenger.messages.getFull).mock.calls].map(
          ([id]) => first.find((item) => item.id === id)?.folder?.id,
        ),
      );
      expect(fetchedFolders).toEqual(new Set(['folder-a', 'folder-b']));
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not touch an unrequested folder during a dirty-folder scan', async () => {
    const index = await createIndex();
    const messenger = fakeMessenger({
      listedHeaders: [header(140, { folderKey: 'folder-a' })],
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      await index.writer.replaceScope([folder('folder-a'), folder('folder-b')]);
      coordinator.start(['folder-a']);
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(messenger.messages.list).toHaveBeenCalledWith('folder-a');
      expect(messenger.messages.list).not.toHaveBeenCalledWith('folder-b');
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('does not delete unseen documents when a folder changes during enumeration', async () => {
    const index = await createIndex();
    const listed = header(141);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const messenger = fakeMessenger({
      listedHeaders: [],
      listPage: async () => {
        await gate;
        return { id: null, messages: [] };
      },
    });
    const gateway = new ThunderbirdGateway();
    await index.writer.replaceScope([folder('folder-a')]);
    await index.writer.upsert({
      ...oldStoredDocument({
        docId: 'epoch-doc',
        headerMessageId: listed.headerMessageId ?? null,
        headerFingerprint: await gateway.headerFingerprint(listed),
      }),
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      coordinator.start(['folder-a']);
      await vi.waitFor(() => expect(messenger.messages.list).toHaveBeenCalled());
      coordinator.start(['folder-a']);
      release();
      await coordinator.stop();
      expect(await index.reader.getDocument('epoch-doc')).toBeDefined();
    } finally {
      release();
      await coordinator.stop();
      await index.close();
    }
  });

  it('updates only flags for a cached body without refetching or reparsing headers', async () => {
    const index = await createIndex();
    const listed = header(106);
    const messenger = fakeMessenger({ listedHeaders: [listed] });
    const gateway = new ThunderbirdGateway();
    const saved = oldStoredDocument({
      docId: 'cached-doc',
      headerMessageId: listed.headerMessageId ?? null,
      subject: listed.subject,
      sentAtMs: listed.date?.getTime() ?? null,
      sizeBytes: listed.size ?? null,
      headerFingerprint: await gateway.headerFingerprint(listed),
      isRead: false,
      isFlagged: false,
    });
    await index.writer.replaceScope([folder('folder-a')]);
    await index.writer.upsert({
      document: saved.document,
      content: { ...saved.content, bodyState: { kind: 'ready', indexedAtMs: Date.now() } },
    });
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(messenger.messages.getFull).not.toHaveBeenCalled();
      expect(messenger.messengerUtilities.parseMailboxString).not.toHaveBeenCalled();
      expect((await index.reader.getDocument('cached-doc'))?.content.values[0]?.literalText).toBe(
        'old body',
      );
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });

  it('limits stale ready-body revalidation while still indexing a new pending mail', async () => {
    const index = await createIndex();
    const count = MAX_BODY_REVALIDATIONS_PER_RUN + 2;
    const listed = Array.from({ length: count }, (_, index) => header(200 + index));
    const pending = header(300);
    const messenger = fakeMessenger({ listedHeaders: [...listed, pending] });
    const gateway = new ThunderbirdGateway();
    await index.writer.replaceScope([folder('folder-a')]);
    for (let i = 0; i < count; i++) {
      const item = listed[i];
      if (!item) throw new Error('test_header_missing');
      const saved = oldStoredDocument({
        docId: `cached-${i}`,
        docNo: i + 1,
        headerMessageId: item.headerMessageId ?? null,
        subject: item.subject,
        sentAtMs: item.date?.getTime() ?? null,
        sizeBytes: item.size ?? null,
        headerFingerprint: await gateway.headerFingerprint(item),
      });
      await index.writer.upsert({
        document: saved.document,
        content: { ...saved.content, bodyState: { kind: 'ready', indexedAtMs: 1 } },
      });
    }
    const coordinator = new IndexCoordinator(index.reader, index.writer);
    try {
      coordinator.start();
      await waitForCompletedScan(index.reader);
      await coordinator.stop();
      expect(messenger.messages.getFull).toHaveBeenCalledTimes(MAX_BODY_REVALIDATIONS_PER_RUN + 1);
      expect((await index.reader.getDocument('cached-20'))?.content.bodyState).toMatchObject({
        kind: 'ready',
        indexedAtMs: 1,
      });
      expect((await index.reader.getDocument('cached-21'))?.content.bodyState).toMatchObject({
        kind: 'ready',
        indexedAtMs: 1,
      });
    } finally {
      await coordinator.stop();
      await index.close();
    }
  });
});

async function readAll(reader: IndexedDbIndexReader): Promise<readonly StoredDocument[]> {
  const values: StoredDocument[] = [];
  for await (const batch of reader.iterateDocuments()) values.push(...batch);
  return values;
}
