import 'fake-indexeddb/auto';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import {
  handlePrimaryRead,
  handleSqliteQuery,
} from '../../../src/storage/sqlite/sqlite-read-operations';
import { decodeRow, type SqliteWireRow } from '../../../src/storage/sqlite/sqlite-payload';
import { decodeFolder } from '../../../src/storage/record-decoders';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  INITIAL_META,
  type DocumentRecord,
  type FolderChoice,
  type IndexJob,
  type IndexedTextRecord,
  type StoredDocument,
} from '../../../src/domain/models';
import {
  IndexDatabase,
  requestValue,
  transactionDone,
  withWriteTransaction,
} from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let databaseSequence = 0;

function databaseName(): string {
  databaseSequence += 1;
  return `contract-test-${databaseSequence}`;
}

function stored(docNo: number, overrides: Partial<DocumentRecord> = {}): StoredDocument {
  const document: DocumentRecord = {
    docId: `doc-${docNo}`,
    docNo,
    folderKey: 'folder-a',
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
    ...overrides,
  };
  const content: IndexedTextRecord = {
    generation: 1,
    docNo,
    normalizationVersion: 1,
    extractionVersion: 1,
    values: [
      { field: 'body', valueId: `body-${docNo}`, literalText: 'body', normalizedText: 'body' },
    ],
    bodyState: { kind: 'ready', indexedAtMs: 1 },
    bodyFingerprint: null,
  };
  return { document, content };
}

function choice(folderKey: string, isSelected: boolean): FolderChoice {
  return { folderKey, accountName: 'Account', name: folderKey, isSelected };
}

async function removeDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('delete_failed'));
    request.onblocked = () => reject(new Error('delete_blocked'));
  });
}

describe('IndexMutationWriter and IndexedDbIndexReader', () => {
  it('does not create a new schema when opening in reader mode', async () => {
    const name = databaseName();
    await expect(new IndexDatabase(name).openReader()).rejects.toThrow();
    await removeDatabase(name);
  });

  it('maintains attachment coverage when extraction, folder or attachment presence changes', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      const a = new Set(['folder-a']);
      const b = new Set(['folder-b']);
      await writer.replaceScope([choice('folder-a', true), choice('folder-b', true)]);
      const item = stored(1, { hasAttachments: true });
      const partial = { ...item.content, extractionVersion: 2, skippedFiles: 1 };
      await writer.upsert(item);
      expect(await reader.fileCoverage(a)).toEqual({ checked: 0, pending: 1, partial: 0 });
      await writer.upsert({ document: item.document, content: partial }, 1);
      expect(await reader.fileCoverage(a)).toEqual({ checked: 1, pending: 0, partial: 1 });
      const moved = { ...item.document, folderKey: 'folder-b' };
      await writer.upsert({ document: moved, content: { ...partial, skippedFiles: 0 } }, 1);
      expect(await reader.fileCoverage(a)).toEqual({ checked: 0, pending: 0, partial: 0 });
      expect(await reader.fileCoverage(b)).toEqual({ checked: 1, pending: 0, partial: 0 });
      await writer.upsert({ document: { ...moved, hasAttachments: false }, content: partial }, 1);
      expect(await reader.fileCoverage(b)).toEqual({ checked: 0, pending: 0, partial: 0 });
      await writer.upsert({ document: moved, content: partial }, 1);
      await writer.remove([moved.docId]);
      expect(await reader.fileCoverage(b)).toEqual({ checked: 0, pending: 0, partial: 0 });
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('migrates legacy coverage once and updates it when a missing sync summary is backfilled', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      const count = 514;
      const folder = 'folder-a';
      await writer.replaceScope([choice(folder, true)]);
      const tx = db.transaction(['documents', 'documentContents', 'folderCounts'], 'readwrite');
      const done = transactionDone(tx);
      for (let index = 1; index <= count; index++) {
        const item = stored(index, { hasAttachments: true });
        tx.objectStore('documents').put(item.document);
        tx.objectStore('documentContents').put({
          ...item.content,
          extractionVersion: 2,
          skippedFiles: 1,
        });
      }
      tx.objectStore('folderCounts').put({
        folderKey: folder,
        documentCount: count,
        ready: count,
        pending: 0,
        failed: 0,
        unavailable: 0,
        encrypted: 0,
      });
      await done;
      const selected = new Set([folder]);
      expect(await reader.fileCoverage(selected)).toEqual({
        checked: 0,
        pending: count,
        partial: 0,
      });
      await writer.backfillFileCoverage();
      await writer.backfillSyncState('doc-1');
      const reads = vi.spyOn(IDBObjectStore.prototype, 'getAll');
      try {
        await writer.backfillFileCoverage();
        expect(await reader.fileCoverage(selected)).toEqual({
          checked: 1,
          pending: count - 1,
          partial: 1,
        });
        expect((await reader.status([folder], true)).fileCoverage).toEqual({
          checked: 1,
          pending: count - 1,
          partial: 1,
        });
        expect(
          reads.mock.contexts.some(
            (store) => store instanceof IDBObjectStore && store.name === 'documents',
          ),
        ).toBe(false);
      } finally {
        reads.mockRestore();
      }
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('removes excluded text and postings across reopen and preserves folder-specific counts', async () => {
    const name = databaseName();
    let db = await new IndexDatabase(name).open();
    try {
      let writer = new IndexMutationWriter(db);
      const folders = [choice('folder-a', true), choice('folder-b', true)];
      await writer.replaceScope(folders);
      const item = stored(1, { hasAttachments: true });
      await writer.upsert({
        ...item,
        content: {
          ...item.content,
          extractionVersion: 2,
          values: [
            ...item.content.values,
            { field: 'file', valueId: 'file:0', literalText: 'unique', normalizedText: 'unique' },
          ],
        },
      });
      const legacy = stored(2, { folderKey: 'folder-b', hasAttachments: false });
      const incoming = {
        ...legacy,
        content: {
          ...legacy.content,
          values: [
            ...legacy.content.values,
            {
              field: 'body' as const,
              valueId: 'file:1',
              literalText: 'legacy',
              normalizedText: 'legacy',
            },
          ],
        },
      };
      await writer.upsert(incoming);
      await writer.setIndexStrategy('ngram');
      await writer.rebuildPostings();
      let reader = new IndexedDbIndexReader(db);
      expect(await reader.status(['folder-a'], true)).toMatchObject({
        documentCount: 1,
        readyCount: 1,
        contentLevel: 'files',
        fileCoverage: { checked: 1, pending: 0, partial: 0 },
      });
      await writer.replaceScope(folders, 'body');
      db.close();
      db = await new IndexDatabase(name).open();
      reader = new IndexedDbIndexReader(db);
      writer = new IndexMutationWriter(db);
      expect((await reader.getDocument('doc-1'))?.content.values.map((v) => v.field)).toEqual([
        'body',
      ]);
      expect(await reader.fileCoverage(new Set(['folder-a']))).toEqual({
        checked: 0,
        pending: 1,
        partial: 0,
      });
      expect((await reader.getDocument('doc-2'))?.content.values.map((v) => v.literalText)).toEqual(
        ['body'],
      );
      await writer.upsert(incoming, 1);
      expect((await reader.getDocument('doc-2'))?.content.values.map((v) => v.literalText)).toEqual(
        ['body'],
      );
      const mixed = {
        ...incoming.content,
        bodyState: { kind: 'encrypted' as const, checkedAtMs: 1 },
      };
      await withWriteTransaction(db, 'documentContents', (tx) => {
        tx.objectStore('documentContents').put(mixed);
      });
      expect(await reader.getDocument('doc-2')).toMatchObject({
        content: { values: [], bodyState: { kind: 'encrypted' } },
      });
      expect(await reader.getDocuments(['doc-2'])).toMatchObject([
        { content: { values: [], bodyState: { kind: 'encrypted' } } },
      ]);
      await withWriteTransaction(db, 'documentContents', (tx) => {
        tx.objectStore('documentContents').put(legacy.content);
      });
      expect((await reader.readMeta()).postingsComplete).toBe(false);
      await writer.replaceScope(folders, 'headers');
      expect((await reader.getDocument('doc-1'))?.content.values).toEqual([]);
      expect(await reader.fileCoverage(new Set(['folder-a']))).toEqual({
        checked: 0,
        pending: 0,
        partial: 0,
      });
      expect(await reader.status(['folder-b'])).toMatchObject({
        contentLevel: 'headers',
        readyCount: 0,
        documentCount: 1,
      });
      await writer.clear();
      expect((await reader.status()).contentLevel).toBe('headers');
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('persists document, content, and revision across a database reopen', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    const writer = new IndexMutationWriter(db);
    expect(await writer.upsert(stored(1))).toBe(true);
    db.close();

    const reopened = await new IndexDatabase(name).open();
    try {
      const reader = new IndexedDbIndexReader(reopened);
      const result = await reader.getDocument('doc-1');
      expect(result?.document.subject).toBe('subject 1');
      expect(result?.content.values[0]?.literalText).toBe('body');
      expect((await reader.readMeta()).revision).toBe(1);
    } finally {
      reopened.close();
      await removeDatabase(name);
    }
  });

  it('uses version and scope revision comparisons to reject stale writes', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      expect(await writer.upsert(stored(1))).toBe(true);

      const current = stored(1, { version: 2, subject: 'current' });
      expect(await writer.upsert(current, 1)).toBe(true);
      const stale = stored(1, { version: 3, subject: 'stale overwrite' });
      expect(await writer.upsert(stale, 1)).toBe(false);
      expect((await reader.getDocument('doc-1'))?.document.subject).toBe('current');

      await writer.replaceScope([choice('folder-a', true)]);
      expect(await writer.upsert(stored(2), undefined, 0)).toBe(false);
      expect(await writer.upsert(stored(2), undefined, 1)).toBe(true);
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('rolls back an already successful request if the writer callback fails', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const originalError = new Error('writer failed after put');
      const result = withWriteTransaction(db, 'meta', async (tx) => {
        await requestValue(tx.objectStore('meta').put(1, 'rollback-marker'));
        throw originalError;
      });
      await expect(result).rejects.toBe(originalError);
      const tx = db.transaction('meta');
      const done = transactionDone(tx);
      expect(await requestValue(tx.objectStore('meta').get('rollback-marker'))).toBeUndefined();
      await done;
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('keeps document, contents, and revision atomic when a unique index rejects a write', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      expect(await writer.upsert(stored(1))).toBe(true);
      const duplicateDocNo = stored(2, { hasAttachments: true });
      const colliding: StoredDocument = {
        document: { ...duplicateDocNo.document, docNo: 1 },
        content: { ...duplicateDocNo.content, docNo: 1 },
      };

      await expect(writer.upsert(colliding)).rejects.toThrow();
      expect(await reader.getDocument('doc-2')).toBeUndefined();
      expect(await reader.fileCoverage(new Set(['folder-a']))).toEqual({
        checked: 0,
        pending: 0,
        partial: 0,
      });
      expect((await reader.readMeta()).revision).toBe(1);
      expect((await reader.getDocument('doc-1'))?.document.subject).toBe('subject 1');
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('removes a document, its active-generation contents, and its job together', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      expect(await writer.upsert(stored(1))).toBe(true);
      const job: IndexJob = {
        jobId: 'job-1',
        docId: 'doc-1',
        expectedVersion: 1,
        scopeRevision: 0,
        state: 'queued',
        claimToken: null,
        attempts: 0,
        nextRunAtMs: 1,
      };
      await writer.putJob(job);

      await writer.remove(['doc-1']);
      expect(await reader.getDocument('doc-1')).toBeUndefined();
      expect(await reader.readJobs()).toEqual([]);
      expect((await reader.readMeta()).revision).toBe(2);
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('clears old-generation records and refuses writes tagged with the retired generation', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const writer = new IndexMutationWriter(db);
      const reader = new IndexedDbIndexReader(db);
      await writer.setPaused(true);
      expect(await writer.upsert(stored(1))).toBe(true);
      await writer.clear();

      const meta = await reader.readMeta();
      expect(meta.generation).toBe(2);
      expect(meta.isPaused).toBe(true);
      expect(await reader.getDocument('doc-1')).toBeUndefined();
      expect(await writer.upsert(stored(2))).toBe(false);

      const newGeneration: StoredDocument = {
        ...stored(2),
        content: { ...stored(2).content, generation: 2 },
      };
      expect(await writer.upsert(newGeneration)).toBe(true);
      expect((await reader.getDocument('doc-2'))?.content.generation).toBe(2);
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });

  it('reads documents in bounded 100-row batches and counts only selected folders', async () => {
    const name = databaseName();
    const db = await new IndexDatabase(name).open();
    try {
      const rows = Array.from({ length: 205 }, (_, index) =>
        stored(index + 1, {
          folderKey: index === 204 ? 'folder-b' : 'folder-a',
        }),
      );
      const transaction = db.transaction(
        ['documents', 'documentContents', 'meta', 'folderStates', 'folderCounts'],
        'readwrite',
      );
      const done = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('transaction_aborted'));
        transaction.onerror = () => reject(transaction.error ?? new Error('transaction_failed'));
      });
      const documentStore = transaction.objectStore('documents');
      const contentStore = transaction.objectStore('documentContents');
      for (const row of rows) {
        documentStore.put(row.document);
        contentStore.put(row.content);
      }
      transaction.objectStore('folderStates').put(choice('folder-a', true));
      transaction.objectStore('folderStates').put(choice('folder-b', false));
      transaction.objectStore('folderCounts').put({
        folderKey: 'folder-a',
        documentCount: 204,
        ready: 204,
        pending: 0,
        failed: 0,
        unavailable: 0,
        encrypted: 0,
      });
      transaction.objectStore('folderCounts').put({
        folderKey: 'folder-b',
        documentCount: 1,
        ready: 1,
        pending: 0,
        failed: 0,
        unavailable: 0,
        encrypted: 0,
      });
      transaction.objectStore('meta').put(
        {
          revision: 1,
          scopeRevision: 1,
          generation: 1,
          nextDocNo: 206,
          isPaused: false,
          isRunning: false,
          discoveredCount: 205,
          lastCheckedAtMs: null,
        },
        'index',
      );
      await done;

      const reader = new IndexedDbIndexReader(db);
      const batchSizes: number[] = [];
      let totalRead = 0;
      for await (const batch of reader.iterateDocuments()) {
        batchSizes.push(batch.length);
        totalRead += batch.length;
      }
      expect(totalRead).toBe(205);
      expect(batchSizes).toEqual([100, 100, 5]);
      expect((await reader.status()).documentCount).toBe(204);
    } finally {
      db.close();
      await removeDatabase(name);
    }
  });
});

it('fills missing RFC thread headers on an existing record without refetching its stored body', async () => {
  const name = databaseName();
  const db = await new IndexDatabase(name).open();
  try {
    const writer = new IndexMutationWriter(db);
    const reader = new IndexedDbIndexReader(db);
    await writer.replaceScope([choice('folder-a', true)]);
    const row = stored(1);
    await writer.upsert(row);
    const meta = await reader.readMeta();
    const thread = {
      references: ['root@example.invalid'],
      inReplyTo: 'parent@example.invalid',
      threadKey: 'ref:root@example.invalid',
    };
    expect(
      await writer.upsertFlags({ ...row.document, ...thread, version: 2 }, 1, meta.scopeRevision),
    ).toBe(true);
    const saved = await reader.getDocument(row.document.docId);
    expect(saved?.document).toMatchObject({ ...thread, version: 2 });
    expect(saved?.content.values[0]?.literalText).toBe('body');
  } finally {
    db.close();
    await removeDatabase(name);
  }
});

it('limits SQL search reads to the current scope and content level across a settings change', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const index = new SqliteIndex(db),
      primary = new SqlitePrimary(index);
    const folders = [choice('folder-a', true), choice('folder-b', false)].map(decodeFolder);
    const nextRunAtMs = Date.now() + 60000;
    const jobs: IndexJob[] = [1, 2].map((i) => ({
      docId: 'doc-' + i,
      jobId: 'job-' + i,
      expectedVersion: 1,
      scopeRevision: 0,
      state: 'retry_wait',
      claimToken: null,
      attempts: 1,
      nextRunAtMs,
    }));
    primary.initialize({ ...INITIAL_META, contentLevel: 'files' }, folders, jobs, []);
    const initial = stored(1),
      hidden = stored(2, { folderKey: 'folder-b' });
    const rich = {
      ...initial,
      content: {
        ...initial.content,
        values: [
          ...initial.content.values,
          {
            field: 'body' as const,
            valueId: 'file:0',
            literalText: 'filecontent',
            normalizedText: 'filecontent',
          },
        ],
      },
    };
    index.apply([
      { id: 1, row: rich },
      { id: 2, row: hidden },
    ]);
    const selection = {
      folders: ['folder-a', 'folder-b'],
      query: { terms: [], fromInclusiveMs: null, toExclusiveMs: null },
      filters: EMPTY_FILTERS,
      terms: [],
      ascending: false,
    };
    const read = (action: 'status' | 'jobs' | 'counts' | 'scope') =>
      handlePrimaryRead(index, primary, { op: 'primaryRead', action }, false);
    const byIds = (ids: string[]) =>
      handlePrimaryRead(index, primary, { op: 'primaryRead', action: 'byIds', ids }, false);
    const fetch = (seq: number, ids: number[]) =>
      handleSqliteQuery(index, primary, { op: 'fetch', epoch: 1, seq, ids }, false);
    const select = (revision: number) =>
      handleSqliteQuery(index, primary, { op: 'select', revision, selection }, false);
    expect(read('status')).toMatchObject({
      jobs: [{ state: 'retry_wait', folderKey: 'folder-a', nextRunAtMs }],
    });
    const status = read('status');
    expect(status && typeof status === 'object' && 'jobs' in status && status.jobs).toEqual([
      { state: 'retry_wait', folderKey: 'folder-a', nextRunAtMs },
    ]);
    expect(read('scope')).toEqual([folders[0]]);
    expect(read('counts')).toMatchObject([{ folderKey: 'folder-a' }]);
    expect(read('jobs')).toBeNull();
    expect(
      handlePrimaryRead(
        index,
        primary,
        { op: 'primaryRead', action: 'documents', after: 0, limit: 5 },
        false,
      ),
    ).toBeNull();
    expect(select(0)).toMatchObject({ ids: [1] });
    expect(byIds(['doc-1', 'doc-2'])).toMatchObject([{ document: { docNo: 1 } }]);
    expect(fetch(0, [2, 1])).toMatchObject([{ doc_no: 1 }]);
    expect(fetch(0, [0])).toBeNull();
    expect(byIds(Array.from({ length: 201 }, (_, i) => 'doc-' + i))).toBeNull();
    const encrypted = {
      ...rich,
      content: { ...rich.content, bodyState: { kind: 'encrypted' as const, checkedAtMs: 1 } },
    };
    index.apply([{ id: 1, row: encrypted }]);
    expect((fetch(0, [1]) as SqliteWireRow[]).map(decodeRow)).toMatchObject([
      { content: { values: [], bodyState: { kind: 'encrypted' } } },
    ]);
    expect(byIds(['doc-1'])).toMatchObject([
      { content: { values: [], bodyState: { kind: 'encrypted' } } },
    ]);
    index.apply([{ id: 1, row: rich }]);
    primary.mutate({ type: 'scope', folders, level: 'body' });
    expect(fetch(0, [1])).toBeNull();
    expect(index.rows([1])[0]?.content.values.map((v) => v.literalText)).toEqual(['body']);
    primary.mutate({ type: 'headers', rows: [{ item: rich, expectedVersion: 1 }] });
    expect(index.rows([1])[0]?.content.values.map((v) => v.literalText)).toEqual(['body']);
    primary.mutate({ type: 'scope', folders, level: 'headers' });
    expect(index.rows([1])[0]?.content.values).toEqual([]);
    // Existing profiles can contain records written before the storage policy was enforced.
    index.apply([{ id: 1, row: rich }]);
    const seq = primary.readMeta().revision;
    const rows = fetch(seq, [1]) as SqliteWireRow[];
    expect(rows.map(decodeRow).map((row) => row.content.values)).toEqual([[]]);
    expect(byIds(['doc-1'])).toMatchObject([{ content: { values: [] } }]);
    primary.mutate({ type: 'scope', folders: [] });
    expect(fetch(seq, [1])).toBeNull();
    const empty = primary.readMeta().revision;
    expect(fetch(empty, [1, 2])).toEqual([]);
    expect(byIds(['doc-1', 'doc-2'])).toEqual([]);
    expect(select(empty)).toMatchObject({ ids: [] });
    expect(read('counts')).toEqual([]);
  } finally {
    db.close();
  }
});
