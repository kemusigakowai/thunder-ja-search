import { requestValue, transactionDone, withWriteTransaction } from '../index-database';
import { decodeDocument, decodeContent, encodeDocument, encodeContent } from '../record-decoders';

const MARKER = 'v2-maintenance';
type Phase = 'headers' | 'contents' | 'postings';

interface Progress {
  readonly phase: Phase;
  readonly cursor: IDBValidKey | null;
}

function progress(raw: unknown): Progress | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'object' ||
    !raw ||
    !('phase' in raw) ||
    !('cursor' in raw) ||
    (raw.phase !== 'headers' && raw.phase !== 'contents' && raw.phase !== 'postings')
  )
    throw new Error('storage_record_invalid');
  const cursor = raw.cursor;
  if (cursor !== null && typeof cursor !== 'string' && !Array.isArray(cursor))
    throw new Error('storage_record_invalid');
  return { phase: raw.phase, cursor };
}

async function stage(db: IDBDatabase): Promise<Phase | undefined> {
  const tx = db.transaction('meta');
  const done = transactionDone(tx);
  const marker = progress(await requestValue(tx.objectStore('meta').get(MARKER)));
  await done;
  return marker?.phase;
}

async function convertContents(
  store: IDBObjectStore,
  keys: readonly IDBValidKey[],
): Promise<number> {
  let characters = 0;
  let processed = 0;
  for (const key of keys) {
    const raw: unknown = await requestValue(store.get(key));
    if (typeof raw !== 'object' || !raw) throw new Error('storage_record_invalid');
    if (!('textFormat' in raw && raw.textFormat === 2)) {
      const content = decodeContent(raw);
      store.put(encodeContent(content));
      for (const value of content.values) characters += value.literalText.length;
    }
    processed++;
    // Bound synchronous compression work for large messages without truncating any text.
    if (characters >= 1_000_000) break;
  }
  return processed;
}

/** 更新したレコードと再開位置を同時に確定する。通常の書込みが先に変換した値は保持する。 */
export async function migrateV2Data(db: IDBDatabase, headersOnly: boolean): Promise<void> {
  let phase = await stage(db);
  while (phase && (!headersOnly || phase === 'headers')) {
    const storeName =
      phase === 'headers'
        ? 'documents'
        : phase === 'contents'
          ? 'documentContents'
          : 'legacyPostings';
    const exists = db.objectStoreNames.contains(storeName);
    phase = await withWriteTransaction<Phase | undefined>(
      db,
      exists ? ['meta', storeName] : ['meta'],
      async (tx) => {
        const meta = tx.objectStore('meta');
        const marker = progress(await requestValue(meta.get(MARKER)));
        if (!marker || marker.phase !== phase) return marker?.phase;
        const store = exists ? tx.objectStore(storeName) : undefined;
        const range =
          marker.cursor === null ? undefined : IDBKeyRange.lowerBound(marker.cursor, true);
        let finished = true;
        let lastKey: IDBValidKey | undefined;
        if (phase === 'headers') {
          if (!store) throw new Error('storage_record_invalid');
          const rows: unknown[] = await requestValue(store.getAll(range, 32));
          for (const raw of rows) {
            const doc = decodeDocument(raw);
            if (typeof raw === 'object' && raw && !('sortDate' in raw))
              store.put(encodeDocument(doc));
            lastKey = doc.docId;
          }
          finished = rows.length < 32;
        } else if (store) {
          const size = phase === 'postings' ? 4096 : 32;
          const keys = await requestValue(store.getAllKeys(range, size));
          let processed = keys.length;
          if (phase === 'contents') processed = await convertContents(store, keys);
          else {
            const first = keys[0];
            const last = keys.at(-1);
            if (first !== undefined && last !== undefined)
              store.delete(IDBKeyRange.bound(first, last));
          }
          lastKey = keys[processed - 1];
          finished = processed === keys.length && keys.length < size;
        } else if (phase === 'contents') throw new Error('storage_record_invalid');
        const nextPhase: Phase | undefined = finished
          ? phase === 'headers'
            ? 'contents'
            : phase === 'contents'
              ? 'postings'
              : undefined
          : phase;
        if (!nextPhase) meta.delete(MARKER);
        else meta.put({ phase: nextPhase, cursor: finished ? null : lastKey }, MARKER);
        return nextPhase;
      },
    );
  }
}
