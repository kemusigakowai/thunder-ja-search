import { POSTING_SHARD_SIZE } from '../../domain/limits.js';
import { EMPTY_FILTERS, INITIAL_META } from '../../domain/models.js';
import { matchHeaderFilters, termSearchesField } from '../../search/document-matcher.js';
import { bodyIndexNeedle, lookupPostingKeys } from '../../search/text-normalizer.js';
import {
  documentPostingGrams,
  independentIndexText,
  literalQuotedKey,
} from '../../search/document-posting-grams.js';
import { prepareQuery, type PreparedTerm } from '../../search/prepared-query.js';
import { lookupGrams, lookupPriority } from '../../search/gram-generator.js';
import { readHeaderContents } from '../header-contents';
import { requestValue, transactionDone } from '../index-database.js';
import { decodeDocument, decodeMeta } from '../record-decoders.js';
import {
  EMPTY_OFFSETS,
  emptyOffsets,
  PostingAccumulator,
  offsetsFromSorted,
  offsetsInOrder,
  updateOffsets,
  validateOffsets,
  type PostingOffsets,
} from './posting-offsets';
import type {
  ContentLevel,
  ParsedQuery,
  SearchFilters,
  SearchMode,
  StoredDocument,
} from '../../domain/models.js';

const READ_BATCH_SIZE = 100;
type PostingKey = [number, string, number];

export interface PostingRecord {
  readonly generation: number;
  readonly gram: string;
  readonly shardNo: number;
  readonly offsets: PostingOffsets;
}

export interface PostingChange {
  readonly old: StoredDocument | undefined;
  readonly next: StoredDocument | undefined;
  readonly oldGrams?: readonly string[];
  readonly nextGrams?: readonly string[];
}

function decodePosting(raw: unknown, key: PostingKey): PostingOffsets {
  if (raw === undefined) return EMPTY_OFFSETS;
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('generation' in raw) ||
    raw.generation !== key[0] ||
    !('gram' in raw) ||
    raw.gram !== key[1] ||
    !('shardNo' in raw) ||
    raw.shardNo !== key[2] ||
    !('offsets' in raw)
  )
    throw new Error('posting_record_invalid');
  return validateOffsets(raw.offsets);
}

export function inPostingGeneration(stored: StoredDocument, generation: number): StoredDocument {
  return { document: stored.document, content: { ...stored.content, generation } };
}

type ShardDeltas = Map<string, Map<number, boolean>>;

function setDelta(
  shards: Map<number, ShardDeltas>,
  docNo: number,
  gram: string,
  add: boolean,
): void {
  const offset = (docNo - 1) % POSTING_SHARD_SIZE;
  const shard = Math.floor((docNo - 1) / POSTING_SHARD_SIZE);
  let deltas = shards.get(shard);
  if (!deltas) {
    deltas = new Map();
    shards.set(shard, deltas);
  }
  let changes = deltas.get(gram);
  if (!changes) {
    changes = new Map();
    deltas.set(gram, changes);
  }
  changes.set(offset, add);
}

function validatedDocNo(stored: StoredDocument | undefined): number | undefined {
  if (!stored) return undefined;
  const { docNo } = stored.document;
  if (
    stored.content.docNo !== docNo ||
    !Number.isInteger(docNo) ||
    docNo < 1 ||
    docNo > 0xffff_ffff
  )
    throw new Error('invalid_document');
  return docNo;
}

/** 1バッチの変更をgram・シャード単位でまとめ、同じpostingは一度だけ読み書きする。 */
export async function replacePostingBatch(
  tx: IDBTransaction,
  changes: readonly PostingChange[],
  generation: number,
  forceAdd = false,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const shards = new Map<number, ShardDeltas>();
    for (const change of changes) {
      const oldNo = validatedDocNo(change.old);
      const nextNo = validatedDocNo(change.next);
      const previous = change.old ? (change.oldGrams ?? documentPostingGrams(change.old)) : [];
      const current = change.next ? (change.nextGrams ?? documentPostingGrams(change.next)) : [];
      // 初回取り込み・再構築では新側だけで済む。比較用集合は同一文書の置換時だけ作る。
      const sameDocument = oldNo !== undefined && oldNo === nextNo;
      const keep = sameDocument ? new Set(current) : undefined;
      const existing = sameDocument && !forceAdd ? new Set(previous) : undefined;
      if (oldNo !== undefined)
        for (const gram of previous) if (!keep?.has(gram)) setDelta(shards, oldNo, gram, false);
      if (nextNo !== undefined)
        for (const gram of current) if (!existing?.has(gram)) setDelta(shards, nextNo, gram, true);
    }
    const store = tx.objectStore('postings');
    for (const [shardNo, deltas] of shards) {
      const entries = [...deltas];
      for (let start = 0; start < entries.length; start += 128) {
        if (signal?.aborted) throw new Error('index_build_cancelled');
        await Promise.all(
          entries.slice(start, start + 128).map(async ([gram, edits]) => {
            const key: PostingKey = [generation, gram, shardNo];
            const previous = decodePosting(await requestValue<unknown>(store.get(key)), key);
            const offsets = updateOffsets(previous, edits);
            if (emptyOffsets(offsets)) store.delete(key);
            else store.put({ generation, gram, shardNo, offsets } satisfies PostingRecord);
          }),
        );
      }
    }
    if (signal?.aborted) throw new Error('index_build_cancelled');
  } catch (error: unknown) {
    try {
      tx.abort();
    } catch {
      /* 元の失敗を呼出元に返す。 */
    }
    throw error;
  }
}

export async function addPostingBatch(
  tx: IDBTransaction,
  items: readonly StoredDocument[],
  generation: number,
  signal?: AbortSignal,
  prepared?: ReadonlyMap<number, readonly string[]>,
): Promise<void> {
  const changes = items.map((next) => {
    const nextGrams = prepared?.get(next.document.docNo);
    return { old: undefined, next, ...(nextGrams ? { nextGrams } : {}) };
  });
  await replacePostingBatch(tx, changes, generation, true, signal);
}

export async function replacePostings(
  tx: IDBTransaction,
  old: StoredDocument | undefined,
  next: StoredDocument | undefined,
): Promise<void> {
  if (next && old && old.content.generation !== next.content.generation) {
    await replacePostingBatch(tx, [{ old, next: undefined }], old.content.generation);
    await replacePostingBatch(tx, [{ old: undefined, next }], next.content.generation);
  } else {
    const generation = next?.content.generation ?? old?.content.generation;
    if (generation !== undefined) await replacePostingBatch(tx, [{ old, next }], generation);
  }
}

function decodeIndexMeta(value: unknown) {
  const meta = value === undefined ? INITIAL_META : decodeMeta(value);
  if (meta.nextDocNo > 0x1_0000_0000) throw new Error('storage_record_invalid');
  return meta;
}

// Each spelling is an AND of grams; equivalent stored keys for a gram are ORed.
type SpellingGrams = readonly (readonly string[])[];

interface LookupTerm {
  readonly index: number;
  readonly spellings: readonly SpellingGrams[];
}

function seedNeedles(term: PreparedTerm, mode: SearchMode, targets: SearchFilters['targetFields']) {
  if (term.excluded || term.field === 'reading' || /[\uD800-\uDFFF]/u.test(term.text)) return [];
  if (mode === 'literal') return [independentIndexText(term.text)];
  return termSearchesField(term, 'body', targets)
    ? term.needles.map(bodyIndexNeedle)
    : term.needles;
}

function lookupTerms(
  query: ParsedQuery,
  mode: SearchMode,
  targets: SearchFilters['targetFields'],
): LookupTerm[] {
  return prepareQuery(query, mode)
    .flatMap((term, index) => {
      const needles = seedNeedles(term, mode, targets);
      if (!needles.length || needles.some((needle) => !needle)) return [];
      const maxGrams = Math.floor(64 / needles.length);
      const spellings = needles.map((needle) =>
        lookupGrams(needle)
          .slice(0, maxGrams)
          .map((key) =>
            mode === 'literal'
              ? term.field === 'body' || term.field === null
                ? [key, literalQuotedKey(key)]
                : [key]
              : lookupPostingKeys(key, mode === 'kana'),
          ),
      );
      const first = spellings[0] ?? [];
      return [
        {
          index,
          spellings,
          priority: lookupPriority(first[0]?.[0] ?? term.text),
          length: first.length,
        },
      ];
    })
    .sort((left, right) => left.priority - right.priority || right.length - left.length);
}

export function hasPostingSeed(
  query: ParsedQuery,
  mode: SearchMode,
  targets?: SearchFilters['targetFields'],
): boolean {
  return prepareQuery(query, mode).some((term) => {
    const needles = seedNeedles(term, mode, targets);
    return needles.length > 0 && needles.every(Boolean);
  });
}

// Only retain sizes seen by the first shard. Dense bitmaps rank behind sparse postings
// without counting their bits. A missing measurement keeps the static order on ties.
type SampleSizes = Map<LookupTerm | readonly string[], number>;

function estimatedCount(offsets: PostingOffsets): number {
  return offsets instanceof Uint16Array ? offsets.length : POSTING_SHARD_SIZE;
}

function promoteRarest<T extends LookupTerm | readonly string[]>(
  items: readonly T[],
  sizes: SampleSizes,
): readonly T[] {
  let first = 0;
  let smallest = Infinity;
  for (const [i, item] of items.entries()) {
    const count = sizes.get(item);
    if (count !== undefined && count < smallest) {
      first = i;
      smallest = count;
    }
  }
  const rarest = items[first];
  return first && rarest ? [rarest, ...items.slice(0, first), ...items.slice(first + 1)] : items;
}

async function shardCandidates(
  store: IDBObjectStore,
  generation: number,
  shardNo: number,
  terms: readonly LookupTerm[],
  aliases: ReadonlyMap<number, readonly number[]> | undefined,
  sample?: SampleSizes,
): Promise<readonly number[]> {
  const firstNo = shardNo * POSTING_SHARD_SIZE + 1;
  const reads = new Map<string, Promise<PostingOffsets>>();
  const read = (gram: string) => {
    let pending = reads.get(gram);
    if (!pending) {
      const key: PostingKey = [generation, gram, shardNo];
      pending = requestValue<unknown>(store.get(key)).then((raw) => decodePosting(raw, key));
      reads.set(gram, pending);
    }
    return pending;
  };
  async function spellingHits(grams: SpellingGrams): Promise<PostingAccumulator> {
    const hits = new PostingAccumulator();
    for (let offset = 0; offset < grams.length;) {
      const size = offset === 0 ? 1 : 4;
      const groups = await Promise.all(
        grams.slice(offset, offset + size).map(async (variants) => {
          const postings = await Promise.all(variants.map(read));
          let offsets = postings[0] ?? EMPTY_OFFSETS;
          if (postings.length > 1) {
            const group = new PostingAccumulator(offsets);
            for (let i = 1; i < postings.length; i++) group.union(postings[i] ?? EMPTY_OFFSETS);
            offsets = group.value;
          }
          sample?.set(variants, estimatedCount(offsets));
          return offsets;
        }),
      );
      for (const group of groups) hits.intersect(group);
      if (emptyOffsets(hits.value)) break;
      offset += size;
    }
    return hits;
  }
  const candidates = new PostingAccumulator();
  for (const term of terms) {
    const { index, spellings } = term;
    const hits = await spellingHits(spellings[0] ?? []);
    for (const spelling of spellings.slice(1)) hits.union((await spellingHits(spelling)).value);
    const aliasNos = aliases?.get(index);
    if (aliasNos?.length) {
      // 連絡先の複数アドレスが同じ候補を返すことがある。
      const aliasOffsets = aliasNos
        .map((n) => n - firstNo)
        .sort((a, b) => a - b)
        .filter((n, i, sorted) => n >= 0 && n < POSTING_SHARD_SIZE && n !== sorted[i - 1]);
      hits.union(offsetsFromSorted(aliasOffsets));
    }
    sample?.set(term, estimatedCount(hits.value));
    candidates.intersect(hits.value);
    if (emptyOffsets(candidates.value)) return [];
  }
  return Array.from(offsetsInOrder(candidates.value), (offset) => firstNo + offset);
}

async function* allDocumentNumbers(db: IDBDatabase): AsyncGenerator<readonly number[]> {
  let previous: number | undefined;
  while (true) {
    const tx = db.transaction('documents');
    const done = transactionDone(tx);
    const range = previous === undefined ? undefined : IDBKeyRange.lowerBound(previous, true);
    const cursor = tx.objectStore('documents').index('docNo').openKeyCursor(range);
    const groups: number[][] = [];
    let currentShard = -1;
    let n = 0;
    await new Promise<void>((resolve, reject) => {
      cursor.onerror = () => reject(new Error('storage_request_failed'));
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) {
          resolve();
          return;
        }
        const docNo = item.key;
        if (
          typeof docNo !== 'number' ||
          !Number.isInteger(docNo) ||
          docNo < 1 ||
          docNo > 0xffff_ffff
        ) {
          reject(new Error('storage_record_invalid'));
          return;
        }
        const shard = Math.floor((docNo - 1) / POSTING_SHARD_SIZE);
        if (shard !== currentShard) {
          groups.push([]);
          currentShard = shard;
        }
        groups.at(-1)?.push(docNo);
        previous = docNo;
        n++;
        if (n < 512) item.continue();
        else resolve();
      };
    });
    await done;
    yield* groups;
    if (n < 512) return;
  }
}

export type AliasCandidates = Map<number, Map<number, number[]>>;
export async function* candidateNumbers(
  db: IDBDatabase,
  query: ParsedQuery,
  mode: SearchMode,
  aliases: AliasCandidates = new Map(),
  targets?: SearchFilters['targetFields'],
): AsyncGenerator<readonly number[]> {
  const metaTx = db.transaction('meta');
  const metaDone = transactionDone(metaTx);
  const rawMeta: unknown = await requestValue(metaTx.objectStore('meta').get('index'));
  const meta = decodeIndexMeta(rawMeta);
  await metaDone;
  let terms = lookupTerms(query, mode, targets);
  const count = meta.nextDocNo - 1;
  const shardCount = Math.ceil(count / POSTING_SHARD_SIZE);
  if (!terms.length) {
    yield* allDocumentNumbers(db);
    return;
  }
  const generation = meta.postingsGeneration ?? meta.generation;
  const canReorder = terms.length > 1 || (terms[0]?.spellings[0]?.length ?? 0) > 1;
  for (let first = 0; first < shardCount; first += 8) {
    const tx = db.transaction('postings');
    const done = transactionDone(tx);
    const store = tx.objectStore('postings');
    const scan = (shard: number, sizes?: SampleSizes) =>
      shardCandidates(store, generation, shard, terms, aliases.get(shard), sizes);
    let start = first;
    let firstResult: readonly number[] | undefined;
    if (first === 0 && shardCount > 1 && canReorder) {
      const sizes: SampleSizes = new Map();
      firstResult = await scan(0, sizes);
      terms = promoteRarest(terms, sizes).map((term) => ({
        ...term,
        spellings: term.spellings.map((spelling) => promoteRarest(spelling, sizes)),
      }));
      start++;
    }
    const end = Math.min(first + 8, shardCount);
    const chunks = await Promise.all(
      Array.from({ length: end - start }, (_, offset) => scan(start + offset)),
    );
    await done;
    if (firstResult) yield firstResult;
    yield* chunks;
  }
}

export async function readCandidateBatch(
  db: IDBDatabase,
  generation: number,
  docNos: readonly number[],
  query: ParsedQuery,
  filters: SearchFilters,
  selectedFolders?: ReadonlySet<string>,
  headersChecked = false,
  level?: ContentLevel,
): Promise<readonly StoredDocument[]> {
  const tx = db.transaction(level === 'headers' ? 'documents' : ['documents', 'documentContents']);
  const done = transactionDone(tx);
  const batch = await readCandidateBatchInTransaction(
    tx,
    generation,
    docNos,
    query,
    filters,
    selectedFolders,
    headersChecked,
    level,
  );
  await done;
  return batch;
}

export async function readCandidateBatchInTransaction(
  tx: IDBTransaction,
  generation: number,
  docNos: readonly number[],
  query: ParsedQuery,
  filters: SearchFilters,
  selectedFolders?: ReadonlySet<string>,
  headersChecked = false,
  level?: ContentLevel,
): Promise<readonly StoredDocument[]> {
  const documents = tx.objectStore('documents').index('docNo');
  // ヘッダーだけで除外できる候補の本文は取得しない。各段階のrequestをまとめて発行する。
  const headers = await Promise.all(
    docNos.map(async (docNo) => {
      const raw: unknown = await requestValue(documents.get(docNo));
      if (raw === undefined) return null;
      const document = decodeDocument(raw);
      if (document.docNo !== docNo) throw new Error('storage_record_invalid');
      return headersChecked || matchHeaderFilters(document, query, filters, selectedFolders)
        ? document
        : null;
    }),
  );
  return readHeaderContents(
    tx,
    generation,
    headers.filter((header) => header !== null),
    level,
  );
}

export async function* iterateCandidates(
  db: IDBDatabase,
  query: ParsedQuery,
  mode: SearchMode,
  filters: SearchFilters = EMPTY_FILTERS,
  selectedFolders?: ReadonlySet<string>,
): AsyncGenerator<readonly StoredDocument[]> {
  const tx = db.transaction('meta');
  const done = transactionDone(tx);
  const meta = decodeIndexMeta(await requestValue(tx.objectStore('meta').get('index')));
  await done;
  for await (const numbers of candidateNumbers(db, query, mode, undefined, filters.targetFields)) {
    if (numbers.length === 0) yield [];
    for (let i = 0; i < numbers.length; i += READ_BATCH_SIZE)
      yield await readCandidateBatch(
        db,
        meta.generation,
        numbers.slice(i, i + READ_BATCH_SIZE),
        query,
        filters,
        selectedFolders,
        false,
        meta.contentLevel,
      );
  }
}
