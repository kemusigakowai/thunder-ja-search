import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { DocumentRecord, IndexedTextRecord } from '../../../src/domain/models';
import { IndexDatabase, transactionDone } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let sequence = 0;

function document(): DocumentRecord {
  return {
    docId: 'stale-generation-doc',
    docNo: 1,
    folderKey: 'folder',
    version: 1,
    headerMessageId: null,
    sentAtMs: 1,
    subject: 'subject',
    fromValues: [],
    toValues: [],
    sizeBytes: null,
    isRead: false,
    isFlagged: false,
    hasAttachments: false,
    headerFingerprint: 'stale-generation',
  };
}

function content(generation: number): IndexedTextRecord {
  return {
    generation,
    docNo: 1,
    normalizationVersion: 1,
    extractionVersion: 1,
    values: [
      {
        field: 'body',
        valueId: 'body:0',
        literalText: 'stale body',
        normalizedText: 'stale body',
      },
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
  });
}

describe('posting backfill generation guards', () => {
  it('rejects content from a generation other than the active metadata generation', async () => {
    const name = `backfill-race-${++sequence}`;
    const db = await new IndexDatabase(name).open();
    try {
      const tx = db.transaction(['documents', 'documentContents'], 'readwrite');
      tx.objectStore('documents').put(document());
      tx.objectStore('documentContents').put(content(2));
      await transactionDone(tx);

      const writer = new IndexMutationWriter(db);
      await writer.setIndexStrategy('ngram');
      await expect(writer.rebuildPostings()).rejects.toThrow('storage_record_invalid');

      const reader = new IndexedDbIndexReader(db);
      expect((await reader.readMeta()).postingsComplete).toBe(false);
    } finally {
      db.close();
      await deleteDatabase(name);
    }
  });
});
