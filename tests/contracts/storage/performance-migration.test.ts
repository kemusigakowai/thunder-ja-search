import 'fake-indexeddb/auto';
import { IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import type { StoredDocument } from '../../../src/domain/models';
import { NORMALIZATION_VERSION, normalizeText } from '../../../src/search/text-normalizer';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { matchDocument } from '../../../src/search/document-matcher';
import { EMPTY_FILTERS } from '../../../src/domain/models';
import { IndexDatabase, requestValue, transactionDone } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let sequence = 0;
function item(docNo: number): StoredDocument {
  return {
    document: {
      docId: `migration-${docNo}`,
      docNo,
      folderKey: 'folder',
      version: 1,
      headerMessageId: null,
      sentAtMs: docNo,
      subject: '人工試験',
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: true,
      headerFingerprint: `test-${docNo}`,
    },
    content: {
      generation: 1,
      docNo,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [
        {
          field: 'body',
          valueId: 'body:0',
          literalText: '日本語ＡＢＣ資料',
          normalizedText: normalizeText('日本語ＡＢＣ資料'),
        },
        {
          field: 'attachment',
          valueId: 'attachment:0',
          literalText: '資料.pdf',
          normalizedText: normalizeText('資料.pdf'),
        },
      ],
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
    },
  };
}
async function postings(db: IDBDatabase): Promise<number> {
  const tx = db.transaction('postings');
  const done = transactionDone(tx);
  const count = await requestValue(tx.objectStore('postings').count());
  await done;
  return count;
}
async function matches(reader: IndexedDbIndexReader): Promise<number[]> {
  const query = parseSearchQuery('body:ＡＢＣ');
  if (!query.ok) throw new Error('invalid_test_query');
  const result: number[] = [];
  for await (const batch of reader.iterateCandidates(query.value, 'normalized'))
    for (const row of batch)
      if (matchDocument(row, query.value, EMPTY_FILTERS, 'normalized'))
        result.push(row.document.docNo);
  return result;
}
async function run(
  test: (
    db: IDBDatabase,
    writer: IndexMutationWriter,
    reader: IndexedDbIndexReader,
  ) => Promise<void>,
): Promise<void> {
  const name = `performance-migration-${++sequence}`;
  const db = await new IndexDatabase(name).open();
  try {
    await test(db, new IndexMutationWriter(db), new IndexedDbIndexReader(db));
  } finally {
    vi.restoreAllMocks();
    db.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(new Error('cleanup_failed'));
    });
  }
}

describe('lightweight storage and cached index migration', () => {
  it('updates flags without losing body or attachments and rejects stale updates', async () => {
    await run(async (_db, writer, reader) => {
      await writer.upsert(item(1));
      const original = await reader.getDocument('migration-1');
      expect(original?.content.values).toEqual(item(1).content.values);
      const document = { ...item(1).document, version: 2, isRead: true, isFlagged: true };
      expect(await writer.upsertFlags(document, 1, 0)).toBe(true);
      expect((await reader.getDocument(document.docId))?.content).toEqual(original?.content);
      expect((await reader.getDocument(document.docId))?.document.isRead).toBe(true);
      expect(await writer.upsertFlags({ ...document, version: 3 }, 1, 0)).toBe(false);
      await writer.replaceScope([]);
      expect(await writer.upsertFlags({ ...document, version: 3 }, 2, 0)).toBe(false);
    });
  });
  it('stores complete ready contents without postings by default', async () => {
    await run(async (db, writer, reader) => {
      expect((await reader.readMeta()).indexStrategy).toBe('text');
      await writer.upsert(item(1));
      expect(await postings(db)).toBe(0);
      expect(await reader.getDocument('migration-1')).toMatchObject({
        document: item(1).document,
        content: { ...item(1).content, normalizationVersion: NORMALIZATION_VERSION },
      });
    });
  });
  it('migrates legacy complete ngram metadata to text without erasing cache or scope', async () => {
    await run(async (db, writer, reader) => {
      await writer.setIndexStrategy('ngram');
      await writer.rebuildPostings();
      await writer.upsert(item(1));
      const original = await reader.getDocument('migration-1');
      expect(original?.content.values).toEqual(item(1).content.values);
      await writer.replaceScope([
        { folderKey: 'folder', accountName: '人工', name: '人工', isSelected: true },
      ]);
      const meta = await reader.readMeta();
      const legacy = { ...meta } as Record<string, unknown>;
      delete legacy.indexStrategy;
      delete legacy.postingsComplete;
      delete legacy.postingsBuildCursor;
      const tx = db.transaction('meta', 'readwrite');
      const done = transactionDone(tx);
      tx.objectStore('meta').put(legacy, 'index');
      await done;
      expect((await reader.readMeta()).postingsComplete).toBe(true);
      expect((await reader.readMeta()).indexStrategy).toBe('ngram');
      expect(await postings(db)).toBeGreaterThan(0);
      await writer.setIndexStrategy('text');
      expect(await reader.getDocument('migration-1')).toEqual(original);
      expect((await reader.readScope())[0]?.isSelected).toBe(true);
      expect((await reader.readMeta()).generation).toBe(meta.generation);
      expect((await reader.readMeta()).nextDocNo).toBe(meta.nextDocNo);
      expect(await postings(db)).toBe(0);
    });
  });
  it('rebuilds complete ngram candidates from retained text', async () => {
    await run(async (_db, writer, reader) => {
      await writer.upsert(item(1));
      await writer.upsert(item(2));
      await writer.setIndexStrategy('ngram');
      expect((await reader.readMeta()).postingsComplete).toBe(false);
      await writer.rebuildPostings();
      expect((await reader.readMeta()).postingsComplete).toBe(true);
      expect(await matches(reader)).toEqual([1, 2]);
    });
  });
  it('resumes interrupted cached backfill without marking partial candidates complete', async () => {
    await run(async (_db, writer, reader) => {
      await writer.upsert(item(1));
      await writer.upsert(item(2));
      await writer.setIndexStrategy('ngram');
      const controller = new AbortController();
      const original = IDBObjectStore.prototype.put;
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (
          this.name === 'meta' &&
          typeof value === 'object' &&
          value !== null &&
          'postingsBuildCursor' in value &&
          value.postingsBuildCursor === 'migration-2'
        )
          controller.abort();
        return original.call(this, value, key);
      });
      await writer.rebuildPostings(controller.signal);
      expect((await reader.readMeta()).postingsComplete).toBe(false);
      expect((await reader.readMeta()).postingsBuildCursor).toBe('migration-2');
      vi.restoreAllMocks();
      await writer.rebuildPostings();
      expect((await reader.readMeta()).postingsComplete).toBe(true);
      expect(await matches(reader)).toEqual([1, 2]);
    });
  });
  it('indexes unchanged cached values on updates during an incomplete backfill', async () => {
    await run(async (_db, writer, reader) => {
      await writer.upsert(item(1));
      await writer.setIndexStrategy('ngram');
      expect(await postings(_db)).toBe(0);
      await writer.beginPostingsRebuild();
      const next = item(1);
      await writer.upsert({ ...next, document: { ...next.document, version: 2, isRead: true } }, 1);
      expect(await matches(reader)).toEqual([1]);
      expect((await reader.readMeta()).postingsComplete).toBe(false);
      await writer.rebuildPostings();
      expect(await matches(reader)).toEqual([1]);
    });
  });
});
