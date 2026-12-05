import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  type DocumentRecord,
  type StoredDocument,
} from '../../../src/domain/models';
import { decodeDocument } from '../../../src/storage/record-decoders';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { parseSearchQuery } from '../../../src/search/query-parser';

let sequence = 0;

function document(docNo: number, folderKey: string): DocumentRecord {
  return {
    docId: `header-${docNo}`,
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
  };
}

function content(docNo: number) {
  return {
    generation: 1,
    docNo,
    normalizationVersion: 1,
    extractionVersion: 1,
    values: [
      { field: 'body', valueId: `body-${docNo}`, literalText: 'needle', normalizedText: 'needle' },
    ],
    bodyState: { kind: 'ready', indexedAtMs: 1 },
    bodyFingerprint: null,
  };
}

async function deleteDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('delete_failed'));
    request.onblocked = () => reject(new Error('delete_blocked'));
  });
}

describe('IndexedDbIndexReader header iteration', () => {
  it('accepts legacy and complete readings and rejects damaged stored maps', () => {
    const doc = { ...document(1, 'selected'), subject: 'Ａ㍻' };
    const valid = { original: doc.subject, kana: 'aへいせい', spans: [[1, 5, 1, 3]] };
    expect(decodeDocument(doc)).toBe(doc);
    expect(decodeDocument({ ...doc, headerReadings: [valid] }).headerReadings).toEqual([valid]);
    for (const invalid of [
      null,
      [],
      [null],
      [{ ...valid, original: 'old subject' }],
      [{ ...valid, kana: 1 }],
      [{ ...valid, spans: null }],
      [{ ...valid, spans: [[1, 5, 1]] }],
      [{ ...valid, spans: [[1, 6, 1, 3]] }],
      [{ ...valid, spans: [[1, 4, 2, 3]] }],
      [
        {
          ...valid,
          spans: [
            [1, 3, 1, 3],
            [2, 4, 2, 4],
          ],
        },
      ],
      [{ ...valid, spans: [[0.5, 2, 0.5, 2]] }],
    ]) {
      expect(() => decodeDocument({ ...doc, headerReadings: invalid })).toThrow(
        'storage_record_invalid',
      );
    }
  });

  it('does not request contents for folder, date, or unknown attachment exclusions', async () => {
    const name = `search-reader-filter-${++sequence}`;
    const db = await new IndexDatabase(name).open();
    const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get');
    try {
      const rows = [
        { ...document(1, 'excluded'), subject: 'needle' },
        { ...document(2, 'selected'), sentAtMs: 5, subject: 'needle' },
        { ...document(3, 'selected'), sentAtMs: 20, hasAttachments: null, subject: 'needle' },
        { ...document(4, 'selected'), sentAtMs: 20, hasAttachments: false, subject: 'needle' },
      ];
      const tx = db.transaction(['documents', 'documentContents'], 'readwrite');
      for (const row of rows) {
        tx.objectStore('documents').put(row);
        tx.objectStore('documentContents').put(content(row.docNo));
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('transaction_failed'));
        tx.onabort = () => reject(tx.error ?? new Error('transaction_aborted'));
      });
      const parsed = parseSearchQuery('needle');
      if (!parsed.ok) throw new Error('query_parse_failed');
      const reader = new IndexedDbIndexReader(db);
      const filters = {
        ...EMPTY_FILTERS,
        folderKeys: ['selected'],
        fromInclusiveMs: 10,
        hasAttachments: false,
      };
      const selected: StoredDocument[] = [];
      for await (const batch of reader.iterateSearchDocuments(
        parsed.value,
        filters,
        new Set(['selected']),
      ))
        selected.push(...batch);
      expect(selected.map((row) => row.document.docNo)).toEqual([4]);
      // One meta read is required; only the one header surviving all predicates reads contents.
      expect(getSpy.mock.calls).toHaveLength(2);

      getSpy.mockClear();
      const excluded = { ...filters, hasAttachments: true };
      for await (const batch of reader.iterateSearchDocuments(
        parsed.value,
        excluded,
        new Set(['selected']),
      ))
        void batch;
      // The candidate set is empty, so no documentContents.get request is issued.
      expect(getSpy.mock.calls).toHaveLength(0);
    } finally {
      getSpy.mockRestore();
      db.close();
      await deleteDatabase(name);
    }
  });

  it('streams metadata-only rows through the folderKey index in bounded batches', async () => {
    const name = `header-reader-${++sequence}`;
    const db = await new IndexDatabase(name).open();
    try {
      const tx = db.transaction('documents', 'readwrite');
      for (let docNo = 1; docNo <= 205; docNo += 1) {
        tx.objectStore('documents').put(document(docNo, docNo === 205 ? 'folder-b' : 'folder-a'));
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('transaction_failed'));
        tx.onabort = () => reject(tx.error ?? new Error('transaction_aborted'));
      });

      const reader = new IndexedDbIndexReader(db);
      const batches: DocumentRecord[][] = [];
      for await (const batch of reader.iterateHeaders('folder-a')) {
        batches.push([...batch]);
      }
      expect(batches.map((batch) => batch.length)).toEqual([100, 100, 4]);
      expect(batches.flat().every((row) => row.folderKey === 'folder-a')).toBe(true);
      expect(
        batches
          .flat()
          .map((row) => row.docNo)
          .sort((a, b) => a - b),
      ).toEqual(Array.from({ length: 204 }, (_, index) => index + 1));

      const allRows: DocumentRecord[] = [];
      for await (const batch of reader.iterateHeaders()) allRows.push(...batch);
      expect(allRows).toHaveLength(205);
      expect(
        allRows
          .map((row) => row.docNo)
          .sort((a, b) => a - b)
          .at(-1),
      ).toBe(205);
    } finally {
      db.close();
      await deleteDatabase(name);
    }
  });

  it('rejects a malformed header row through the generator', async () => {
    const name = `header-reader-corrupt-${++sequence}`;
    const db = await new IndexDatabase(name).open();
    try {
      const tx = db.transaction('documents', 'readwrite');
      tx.objectStore('documents').put({ docId: 'bad-header', folderKey: 'folder-a' });
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('transaction_failed'));
        tx.onabort = () => reject(tx.error ?? new Error('transaction_aborted'));
      });
      const reader = new IndexedDbIndexReader(db);
      const consume = async (): Promise<void> => {
        for await (const batch of reader.iterateHeaders('folder-a')) {
          // malformed row is expected to reject before a batch is yielded
          void batch;
        }
      };
      await expect(consume()).rejects.toThrow('storage_record_invalid');
    } finally {
      db.close();
      await deleteDatabase(name);
    }
  });
});
