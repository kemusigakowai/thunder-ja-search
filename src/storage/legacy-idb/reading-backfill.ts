import type { DocumentRecord } from '../../domain/models';
import { READING_DICTIONARY_VERSION } from '../../search/readings';
import { prepareHeaderReadings } from '../../services/header-reading-maintenance';
import {
  markSqliteDocument,
  readIndexMeta,
  requestValue,
  transactionDone,
  withWriteTransaction,
} from '../index-database';
import { decodeDocument, encodeDocument } from '../record-decoders';
import {
  ensureIndexedDbReadingVersion,
  readingCursorKey,
  ReadingIndexChanges,
  reusableReadings,
} from '../header-reading-index';

async function writable(tx: IDBTransaction) {
  const meta = tx.objectStore('meta');
  const [primary, blocked] = await Promise.all([
    requestValue(meta.get('sqlitePrimary')),
    requestValue(meta.get('sqliteIncompatible')),
  ]);
  return !primary && !blocked;
}

// Resolve each cursor request inside the same transaction. A large header can
// end a page before the row limit, and the writer retains only its gram edits.
async function visitHeaders(
  tx: IDBTransaction,
  after: number,
  limit: number,
  visit: (document: DocumentRecord) => boolean,
): Promise<boolean> {
  const request = tx
    .objectStore('documents')
    .index('docNo')
    .openCursor(IDBKeyRange.lowerBound(after, true));
  let entry = await requestValue(request);
  let count = 0;
  while (entry) {
    if (!visit(decodeDocument(entry.value)) || ++count >= limit) return true;
    entry.continue();
    entry = await requestValue(request);
  }
  return false;
}

/** Prepare outside the writer transaction. Reread the page at commit time so a rename,
 * deletion, late body or receipt between the two transactions keeps its current fields. */
export async function updateIndexedDbReadings(db: IDBDatabase, batchSize = 64): Promise<boolean> {
  const read = db.transaction(['meta', 'documents']);
  if (!(await writable(read))) return false;
  const store = read.objectStore('meta');
  if ((await requestValue(store.get('readingVersion'))) !== READING_DICTIONARY_VERSION) {
    await withWriteTransaction(db, ['meta', 'documents'], async (tx) => {
      if (await writable(tx)) await ensureIndexedDbReadingVersion(tx);
    });
    return true;
  }
  const cursor = await requestValue<number | undefined>(store.get(readingCursorKey));
  if (cursor === undefined) return false;
  const done = transactionDone(read);
  const meta = await readIndexMeta(read);
  const inputs: Pick<DocumentRecord, 'docId' | 'subject' | 'fromValues' | 'toValues'>[] = [];
  let readThrough = cursor;
  let characters = 0;
  await visitHeaders(read, cursor, batchSize, (doc) => {
    readThrough = doc.docNo;
    if (doc.headerReadingVersion !== READING_DICTIONARY_VERSION) {
      const { docId, subject, fromValues, toValues } = doc;
      inputs.push({ docId, subject, fromValues, toValues });
      characters += docId.length + subject.length;
      for (const values of [fromValues, toValues])
        for (const box of values)
          characters +=
            32 +
            box.headerText.length +
            (box.displayName?.length ?? 0) +
            (box.address?.length ?? 0);
    }
    return characters < 512 * 1024;
  });
  await done;
  const prepared = await prepareHeaderReadings(inputs);

  return withWriteTransaction(db, ['meta', 'documents'], async (tx) => {
    if (!(await writable(tx))) return false;
    const state = await readIndexMeta(tx);
    const metaStore = tx.objectStore('meta');
    if (
      state.generation !== meta.generation ||
      (await requestValue(metaStore.get(readingCursorKey))) !== cursor
    )
      return true;
    const readingIndex = new ReadingIndexChanges();
    let updated = false;
    let last = cursor;
    const more = await visitHeaders(tx, cursor, batchSize, (current) => {
      if (current.docNo > readThrough) return false;
      if (current.headerReadingVersion !== READING_DICTIONARY_VERSION) {
        const readings = reusableReadings(current, prepared.get(current.docId));
        if (!readings) return false;
        readingIndex.replace(current.docNo, current.headerReadings, readings);
        tx.objectStore('documents').put(
          encodeDocument({
            ...current,
            headerReadings: readings,
            headerReadingVersion: READING_DICTIONARY_VERSION,
          }),
        );
        markSqliteDocument(tx, current.docNo);
        updated = true;
      }
      last = current.docNo;
      return true;
    });
    await readingIndex.commit(tx);
    if (updated) metaStore.put({ ...state, revision: state.revision + 1 }, 'index');
    if (more) {
      metaStore.put(last, readingCursorKey);
      return true;
    }
    metaStore.delete(readingCursorKey);
    return false;
  });
}

export async function backfillHeaderReadings(db: IDBDatabase, batchSize = 64): Promise<void> {
  while (await updateIndexedDbReadings(db, batchSize))
    await new Promise((resolve) => setTimeout(resolve, 10));
}
