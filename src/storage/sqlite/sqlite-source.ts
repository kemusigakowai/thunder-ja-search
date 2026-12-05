import { limitStoredContent } from '../content-level';
import type { DocumentRecord, IndexMeta, StoredDocument } from '../../domain/models';
import { requestValue, readIndexMeta, withWriteTransaction } from '../index-database';
import { readHeaderContents } from '../header-contents';
import { decodeDocument, decodeContent } from '../record-decoders';

interface Dirty {
  readonly id: number;
  readonly seq: number;
}
export interface SqliteChange extends Dirty {
  readonly row?: StoredDocument;
}
const sources = ['documents', 'documentContents', 'meta', 'sqliteDirty'];

export async function readSqliteState(db: IDBDatabase) {
  const tx = db.transaction('meta');
  const [meta, seq] = await Promise.all([
    readIndexMeta(tx),
    requestValue(tx.objectStore('meta').get('sqliteSequence')),
  ]);
  return { epoch: meta.generation, seq: Number(seq ?? 0), revision: meta.revision };
}

// The initial migration and bulk imports normally cover consecutive docNos.
// One range request avoids a cross-process IndexedDB round trip for every mail.
function contiguous(ids: readonly number[]): boolean {
  const first = ids[0];
  return first !== undefined && ids.length > 1 && ids.every((id, i) => id === first + i);
}

async function getByNumbers<T>(
  store: IDBObjectStore | IDBIndex,
  ids: readonly number[],
  key: (id: number) => IDBValidKey,
): Promise<T[]> {
  const first = ids[0],
    last = ids.at(-1);
  if (first !== undefined && last !== undefined && contiguous(ids)) {
    return requestValue(store.getAll(IDBKeyRange.bound(key(first), key(last))));
  }
  const records = await Promise.all(
    ids.map((id) => requestValue<T | undefined>(store.get(key(id)))),
  );
  const found: T[] = [];
  for (const row of records) if (row !== undefined) found.push(row);
  return found;
}

async function sourceRows(tx: IDBTransaction, meta: IndexMeta, documents: DocumentRecord[]) {
  if (meta.contentLevel === 'headers')
    return readHeaderContents(tx, meta.generation, documents, 'headers');
  const raw = await getByNumbers<unknown>(
    tx.objectStore('documentContents'),
    documents.map((d) => d.docNo),
    (id) => [meta.generation, id],
  );
  const contents = new Map(
    raw.map((row) => {
      const content = decodeContent(row);
      return [content.docNo, content] as const;
    }),
  );
  const pending = await readHeaderContents(
    tx,
    meta.generation,
    documents.filter((doc) => !contents.has(doc.docNo)),
    'headers',
  );
  for (const row of pending) contents.set(row.document.docNo, row.content);
  return documents.flatMap((document) => {
    const content = contents.get(document.docNo);
    return content ? [limitStoredContent({ document, content }, meta.contentLevel)] : [];
  });
}

export async function readSqliteSnapshot(
  db: IDBDatabase,
  after: number,
  limit: number,
): Promise<SqliteChange[]> {
  const tx = db.transaction(sources);
  const index = tx.objectStore('documents').index('docNo');
  const [meta, headers] = await Promise.all([
    readIndexMeta(tx),
    requestValue(index.getAll(IDBKeyRange.lowerBound(after, true), limit)),
  ]);
  const decoded = headers.map(decodeDocument);
  const [rows, marks] = await Promise.all([
    sourceRows(tx, meta, decoded),
    getByNumbers<Dirty>(
      tx.objectStore('sqliteDirty'),
      decoded.map((doc) => doc.docNo),
      (id) => id,
    ),
  ]);
  const byId = new Map(rows.map((row) => [row.document.docNo, row]));
  const sequences = new Map(marks.map((mark) => [mark.id, mark.seq]));
  return decoded.map(({ docNo: id }) => {
    const row = byId.get(id),
      seq = sequences.get(id) ?? 0;
    return row ? { id, seq, row } : { id, seq };
  });
}

export async function readSqliteChanges(
  db: IDBDatabase,
  limit: number,
  after?: number,
): Promise<SqliteChange[]> {
  const tx = db.transaction(sources);
  const [meta, changes] = await Promise.all([
    readIndexMeta(tx),
    requestValue<Dirty[]>(
      tx
        .objectStore('sqliteDirty')
        .getAll(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), limit),
    ),
  ]);
  const headers = await getByNumbers<unknown>(
    tx.objectStore('documents').index('docNo'),
    changes.map((c) => c.id),
    (id) => id,
  );
  const rows = await sourceRows(tx, meta, headers.map(decodeDocument));
  const byId = new Map(rows.map((row) => [row.document.docNo, row]));
  return changes.map((change) => {
    const row = byId.get(change.id);
    return row ? { ...change, row } : change;
  });
}

export function acknowledgeSqliteChanges(
  db: IDBDatabase,
  changes: readonly Dirty[],
): Promise<void> {
  return withWriteTransaction(db, 'sqliteDirty', async (tx) => {
    const dirty = tx.objectStore('sqliteDirty');
    const marks = await getByNumbers<Dirty>(
      dirty,
      changes.map((c) => c.id),
      (id) => id,
    );
    const expected = new Map(changes.map((c) => [c.id, c.seq]));
    const ids = marks.filter((mark) => mark.seq === expected.get(mark.id)).map((mark) => mark.id);
    const first = ids[0],
      last = ids.at(-1);
    if (first !== undefined && last !== undefined && contiguous(ids))
      dirty.delete(IDBKeyRange.bound(first, last));
    else for (const id of ids) dirty.delete(id);
  });
}
