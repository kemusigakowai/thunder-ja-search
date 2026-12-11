import type { DocumentRecord, HeaderReading } from '../domain/models';
import { headerNames, READING_DICTIONARY_VERSION } from '../search/readings';
import { POSTING_SHARD_SIZE } from '../domain/limits';
import {
  EMPTY_OFFSETS,
  updateOffsets,
  validateOffsets,
  emptyOffsets,
  offsetsInOrder,
  PostingAccumulator,
  type PostingOffsets,
} from './legacy-idb/posting-offsets';
import { requestValue } from './index-database';

const coveredKey = 'reading-v1-covered';
const gramKey = 'reading-v1-gram';
export const readingCursorKey = 'reading-v1-cursor';

function prefixRange(prefix: IDBValidKey[]) {
  return IDBKeyRange.bound(prefix, [...prefix, []], false, true);
}

function grams(rows: readonly HeaderReading[] | undefined): Set<string> {
  const result = new Set<string>();
  for (const row of rows ?? []) {
    for (const [chunk] of row.kana.matchAll(/[ぁ-ゖー]{2,}/gu)) {
      for (let i = 1; i < chunk.length; i++) result.add(chunk.slice(i - 1, i + 1));
    }
  }
  return result;
}

interface ReadingShard {
  shard: number;
  offsets: PostingOffsets;
}

function decodeShard(row: unknown, expected?: number): ReadingShard {
  if (
    typeof row !== 'object' ||
    row === null ||
    !('shard' in row) ||
    typeof row.shard !== 'number' ||
    !Number.isSafeInteger(row.shard) ||
    row.shard < 0 ||
    (expected !== undefined && expected !== row.shard) ||
    !('offsets' in row)
  )
    throw new Error('posting_record_invalid');
  return { shard: row.shard, offsets: validateOffsets(row.offsets) };
}

function coveredCount(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0)
    throw new Error('storage_record_invalid');
  return raw;
}

/** Coalesce a document batch before changing the sparse or bitmap postings. */
export class ReadingIndexChanges {
  private coverageDelta = 0;
  private readonly changes = new Map<string, Map<number, Map<number, boolean>>>();

  replace(
    docNo: number,
    old: readonly HeaderReading[] | undefined,
    next: readonly HeaderReading[] | undefined,
  ) {
    if (old === next) return;
    this.coverageDelta += Number(!!next) - Number(!!old);
    const previous = grams(old);
    const current = grams(next);
    const shard = Math.floor((docNo - 1) / POSTING_SHARD_SIZE);
    const offset = (docNo - 1) % POSTING_SHARD_SIZE;
    const change = (gram: string, add: boolean) => {
      const shards = this.changes.get(gram) ?? new Map<number, Map<number, boolean>>();
      const offsets = shards.get(shard) ?? new Map<number, boolean>();
      offsets.set(offset, add);
      shards.set(shard, offsets);
      this.changes.set(gram, shards);
    };
    for (const gram of previous) if (!current.has(gram)) change(gram, false);
    for (const gram of current) if (!previous.has(gram)) change(gram, true);
  }

  async commit(tx: IDBTransaction) {
    const store = tx.objectStore('meta');
    if (this.coverageDelta) {
      const count = await requestValue<unknown>(store.get(coveredKey));
      const updated = coveredCount(count) + this.coverageDelta;
      if (updated < 0) throw new Error('storage_record_invalid');
      store.put(updated, coveredKey);
    }
    const writes: Promise<void>[] = [];
    for (const [gram, shards] of this.changes) {
      for (const [shard, edits] of shards) {
        const key = [gramKey, gram, shard];
        writes.push(
          requestValue<unknown>(store.get(key)).then((row) => {
            const previous = row === undefined ? EMPTY_OFFSETS : decodeShard(row, shard).offsets;
            const offsets = updateOffsets(previous, edits);
            if (emptyOffsets(offsets)) store.delete(key);
            else store.put({ shard, offsets } satisfies ReadingShard, key);
          }),
        );
        if (writes.length === 128) {
          await Promise.all(writes);
          writes.length = 0;
        }
      }
    }
    await Promise.all(writes);
  }
}

/** The version identifies the target dictionary. A cursor means rows still need checking. */
export async function ensureIndexedDbReadingVersion(tx: IDBTransaction) {
  const meta = tx.objectStore('meta');
  if ((await requestValue(meta.get('readingVersion'))) === READING_DICTIONARY_VERSION) return;
  if (await requestValue(tx.objectStore('documents').count())) meta.put(0, readingCursorKey);
  else meta.delete(readingCursorKey);
  meta.put(READING_DICTIONARY_VERSION, 'readingVersion');
}

export function clearReadingIndex(tx: IDBTransaction) {
  const store = tx.objectStore('meta');
  store.delete(coveredKey);
  store.delete(prefixRange([gramKey]));
  store.delete(readingCursorKey);
  store.put(READING_DICTIONARY_VERSION, 'readingVersion');
}

async function missingIn(tx: IDBTransaction): Promise<boolean> {
  const [all, covered] = await Promise.all([
    requestValue(tx.objectStore('documents').count()),
    requestValue<unknown>(tx.objectStore('meta').get(coveredKey)),
  ]);
  return coveredCount(covered) !== all;
}

export function hasLegacyReadings(db: IDBDatabase): Promise<boolean> {
  return missingIn(db.transaction(['documents', 'meta']));
}

export async function readingCandidates(
  db: IDBDatabase,
  pattern: RegExp,
): Promise<readonly number[] | undefined> {
  const fixed = /^[ぁ-ゖー]{2,}/u.exec(pattern.source)?.[0];
  if (!fixed) return undefined;
  const tx = db.transaction(['meta', 'documents']);
  if (await missingIn(tx)) return undefined;
  const store = tx.objectStore('meta');
  const pairs = [...grams([{ original: '', kana: fixed, spans: [] }])];
  const postings = await Promise.all(
    pairs.map(async (pair) => {
      const rows = await requestValue<unknown[]>(store.getAll(prefixRange([gramKey, pair])));
      return rows.map((row) => decodeShard(row));
    }),
  );
  postings.sort((a, b) => a.length - b.length);
  const [first, ...others] = postings;
  const remaining = others.map((rows) => new Map(rows.map((row) => [row.shard, row.offsets])));
  const found: number[] = [];
  for (const { shard, offsets } of first ?? []) {
    const common = new PostingAccumulator(offsets);
    for (const group of remaining) {
      common.intersect(group.get(shard) ?? EMPTY_OFFSETS);
      if (emptyOffsets(common.value)) break;
    }
    for (const offset of offsetsInOrder(common.value))
      found.push(shard * POSTING_SHARD_SIZE + offset + 1);
  }
  return found;
}

export function reusableReadings(
  document: DocumentRecord,
  rows: readonly HeaderReading[] | undefined,
) {
  if (!rows) return undefined;
  const names = headerNames(document);
  return names.length === rows.length && names.every((name, i) => rows[i]?.original === name)
    ? rows
    : undefined;
}

/** A queued body may carry an older snapshot; a freshly prepared header can also
 * overtake a legacy row. Prefer the newest cache whose names still match. */
export function mergeHeaderReadings(
  incoming: DocumentRecord,
  stored?: DocumentRecord,
): DocumentRecord {
  const old = reusableReadings(incoming, stored?.headerReadings);
  if (
    !old ||
    (incoming.headerReadings &&
      (incoming.headerReadingVersion ?? 1) > (stored?.headerReadingVersion ?? 1))
  )
    return incoming;
  const result = { ...incoming, headerReadings: old };
  if (stored?.headerReadingVersion === undefined) delete result.headerReadingVersion;
  else result.headerReadingVersion = stored.headerReadingVersion;
  return result;
}
