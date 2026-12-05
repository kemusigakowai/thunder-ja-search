import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IndexDatabase, transactionDone, requestValue } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { LinearSearchEngine } from '../../../src/search/linear-search-engine';
import { normalizeText } from '../../../src/search/text-normalizer';
import { EMPTY_FILTERS, type StoredDocument } from '../../../src/domain/models';
function item(
  no: number,
  text = 'needle',
  docId = `d${String(no).padStart(3, '0')}`,
  version = 1,
): StoredDocument {
  return {
    document: {
      docId,
      docNo: no,
      version,
      folderKey: 'a',
      subject: '',
      sentAtMs: no,
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerMessageId: null,
      headerFingerprint: 'a',
    },
    content: {
      generation: 1,
      docNo: no,
      normalizationVersion: 3,
      extractionVersion: 1,
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
      values: [
        { field: 'body', valueId: 'body', literalText: text, normalizedText: normalizeText(text) },
      ],
    },
  };
}
async function run(
  action: (
    writer: IndexMutationWriter,
    reader: IndexedDbIndexReader,
    db: IDBDatabase,
  ) => Promise<void>,
) {
  const db = await new IndexDatabase(`generations-${crypto.randomUUID()}`).open();
  try {
    await action(new IndexMutationWriter(db), new IndexedDbIndexReader(db), db);
  } finally {
    vi.restoreAllMocks();
    db.close();
    indexedDB.deleteDatabase(db.name);
  }
}
async function results(reader: IndexedDbIndexReader, text: string) {
  const parsed = parseSearchQuery(text);
  if (!parsed.ok) throw new Error('query');
  const items: StoredDocument[] = [];
  for await (const batch of reader.iterateCandidates(parsed.value, 'normalized'))
    items.push(...batch);
  return new LinearSearchEngine()
    .search(items, parsed.value, EMPTY_FILTERS)
    .map((row) => row.document.docId);
}
describe('shadow posting generations and grouped writes', () => {
  it('keeps the old index searchable through stop/reopen and catches updates, additions and deletions before switching', async () =>
    run(async (writer, reader, db) => {
      const count = 160;
      for (let no = 1; no <= count; no++) await writer.upsert(item(no));
      await writer.setIndexStrategy('ngram');
      await writer.rebuildPostings();
      const before = await reader.readMeta();
      await writer.beginPostingsRebuild();
      const stop = new AbortController();
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (
          this.name === 'meta' &&
          typeof value === 'object' &&
          value !== null &&
          'postingsBuildCursor' in value &&
          value.postingsBuildCursor !== null
        )
          stop.abort();
        return put.call(this, value, key);
      });
      await writer.rebuildPostings(stop.signal);
      spy.mockRestore();
      const partial = await reader.readMeta();
      expect(partial.postingsComplete).toBe(true);
      expect(partial.postingsGeneration).toBe(before.postingsGeneration);
      expect(partial.revision).toBe(before.revision);
      expect(partial.postingsBuild?.processed).toBeGreaterThan(0);
      expect(partial.postingsBuild?.processed).toBeLessThan(count);
      expect((await results(reader, 'needle')).length).toBe(count);
      await writer.upsert(item(2, 'changed', 'd002', 2), 1);
      await writer.remove(['d003']);
      await writer.upsert(item(1000, 'changed', 'd000'));
      // 新しいwriter/readerでも保存済みの作成位置を引き継ぐ。
      const resumed = new IndexMutationWriter(db);
      await resumed.rebuildPostings();
      expect((await reader.readMeta()).postingsBuild).toBeNull();
      expect((await reader.readMeta()).postingsGeneration).not.toBe(before.postingsGeneration);
      expect(await results(reader, 'changed')).toEqual(['d000', 'd002']);
      expect((await results(reader, 'needle')).length).toBe(count - 2);
      expect((await reader.getDocument('d002'))?.content.values[0]?.literalText).toBe('changed');
      expect((await reader.readMeta()).generation).toBe(1);
    }));
  it('cancels a batch between posting requests without advancing the checkpoint or changing the active generation', async () =>
    run(async (writer, reader) => {
      await writer.upsert(item(1));
      await writer.setIndexStrategy('ngram');
      await writer.rebuildPostings();
      const before = await reader.readMeta();
      await writer.beginPostingsRebuild();
      const stop = new AbortController();
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === 'postings') stop.abort();
        return put.call(this, value, key);
      });
      await writer.rebuildPostings(stop.signal);
      spy.mockRestore();
      expect((await reader.readMeta()).postingsBuild?.processed).toBe(0);
      expect((await reader.readMeta()).postingsGeneration).toBe(before.postingsGeneration);
      expect(await results(reader, 'needle')).toEqual(['d001']);
      await writer.rebuildPostings();
      expect((await reader.readMeta()).postingsBuild).toBeNull();
    }));

  it('rolls back an interrupted batch while retaining the active index and checkpoint', async () =>
    run(async (writer, reader, db) => {
      await writer.upsert(item(1));
      await writer.setIndexStrategy('ngram');
      await writer.rebuildPostings();
      await writer.beginPostingsRebuild();
      const before = await reader.readMeta();
      const put = IDBObjectStore.prototype.put;
      let writes = 0;
      const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (this.name === 'postings' && ++writes === 2) throw new Error('synthetic_write_failure');
        return put.call(this, value, key);
      });
      await expect(writer.rebuildPostings()).rejects.toThrow('synthetic_write_failure');
      spy.mockRestore();
      expect((await reader.readMeta()).postingsBuild?.processed).toBe(0);
      expect(await results(reader, 'needle')).toEqual(['d001']);
      const tx = db.transaction('postings');
      const done = transactionDone(tx);
      const generation = before.postingsBuild?.generation;
      if (generation === undefined) throw new Error('build_missing');
      expect(
        await requestValue(
          tx
            .objectStore('postings')
            .count(IDBKeyRange.bound([generation], [generation + 1], false, true)),
        ),
      ).toBe(0);
      await done;
      await writer.rebuildPostings();
      expect(await results(reader, 'needle')).toEqual(['d001']);
    }));
});
