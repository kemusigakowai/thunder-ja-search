import { markSqliteDocument } from '../index-database';
import { requestValue, transactionDone, withWriteTransaction } from '../index-database';
import { decodeDocument, encodeDocument } from '../record-decoders';
import {
  hasLegacyReadings,
  readingCursorKey,
  ReadingIndexChanges,
  reusableReadings,
} from '../header-reading-index';
import { prepareHeaderReadings } from '../../services/header-reading-maintenance';

/** Persist progress after each batch. An interrupted or concurrent sync cannot overwrite newer headers. */
export async function backfillHeaderReadings(db: IDBDatabase, batchSize = 64): Promise<void> {
  if (!(await hasLegacyReadings(db))) return;
  for (;;) {
    const read = db.transaction(['meta', 'documents']);
    const done = transactionDone(read);
    const cursor = await requestValue<unknown>(read.objectStore('meta').get(readingCursorKey));
    const rows = (
      await requestValue<unknown[]>(
        read
          .objectStore('documents')
          .index('docNo')
          .getAll(
            typeof cursor === 'number' ? IDBKeyRange.lowerBound(cursor, true) : undefined,
            batchSize,
          ),
      )
    ).map(decodeDocument);
    await done;
    const missing = rows.filter((doc) => !doc.headerReadings);
    const byId = await prepareHeaderReadings(missing);
    await withWriteTransaction(db, ['meta', 'documents'], async (tx) => {
      const docs = tx.objectStore('documents');
      const readingIndex = new ReadingIndexChanges();
      for (const doc of missing) {
        const raw = await requestValue<unknown>(docs.get(doc.docId));
        if (!raw) continue;
        const current = decodeDocument(raw);
        const readings = reusableReadings(current, byId.get(doc.docId));
        if (current.headerReadings || !readings) continue;
        markSqliteDocument(tx, current.docNo);
        docs.put(encodeDocument({ ...current, headerReadings: readings }));
        readingIndex.replace(current.docNo, undefined, readings);
      }
      await readingIndex.commit(tx);
      const last = rows.at(-1);
      if (last && rows.length === batchSize)
        tx.objectStore('meta').put(last.docNo, readingCursorKey);
      else tx.objectStore('meta').delete(readingCursorKey);
    });
    if (rows.length < batchSize) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
