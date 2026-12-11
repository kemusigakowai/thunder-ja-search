import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { INITIAL_META } from '../../../src/domain/models';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import {
  handlePrimaryRead,
  handleSqliteQuery,
  type PrimaryReadRequest,
} from '../../../src/storage/sqlite/sqlite-read-operations';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import {
  ensureGramsVersion,
  prepareSqliteSeed,
  sqliteMatchExpression,
} from '../../../src/storage/sqlite/sqlite-grams';
import { NORMALIZATION_VERSION } from '../../../src/search/text-normalizer';
import { KANJI_VARIANT_GROUPS } from '../../../src/search/kanji-variants';
import 'fake-indexeddb/auto';
import {
  PostingAccumulator,
  offsetsFromSorted,
  offsetsInOrder,
} from '../../../src/storage/legacy-idb/posting-offsets';
import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  type DocumentRecord,
  type IndexedFieldValue,
  type IndexedTextRecord,
  type ParsedQuery,
  type SearchMode,
  type SearchFilters,
  type StoredDocument,
} from '../../../src/domain/models';
import { matchDocument } from '../../../src/search/document-matcher';
import { LinearSearchEngine } from '../../../src/search/linear-search-engine';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { normalizeText } from '../../../src/search/text-normalizer';
import { IndexDatabase, requestValue } from '../../../src/storage/index-database';
import { candidateNumbers } from '../../../src/storage/legacy-idb/posting-index';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

let sequence = 0;

interface StoredOptions {
  readonly subject?: string;
  readonly bodyTexts?: readonly string[];
  readonly bodyValueIds?: readonly string[];
  readonly overrides?: Partial<DocumentRecord>;
}

function stored(docNo: number, options: StoredOptions = {}): StoredDocument {
  const document: DocumentRecord = {
    docId: `posting-doc-${docNo}`,
    docNo,
    folderKey: 'folder-a',
    version: 1,
    headerMessageId: null,
    sentAtMs: docNo,
    subject: options.subject ?? '',
    fromValues: [],
    toValues: [],
    sizeBytes: null,
    isRead: false,
    isFlagged: false,
    hasAttachments: false,
    headerFingerprint: `posting-fingerprint-${docNo}`,
    ...options.overrides,
  };
  const values: IndexedFieldValue[] = (options.bodyTexts ?? []).map((text, index) => ({
    field: 'body',
    valueId: options.bodyValueIds?.[index] ?? `body:${index}`,
    literalText: text,
    normalizedText: normalizeText(text),
  }));
  const content: IndexedTextRecord = {
    generation: 1,
    docNo,
    normalizationVersion: 1,
    extractionVersion: 1,
    values,
    bodyState: { kind: 'ready', indexedAtMs: 1 },
    bodyFingerprint: null,
  };
  return { document, content };
}

function query(text: string): ParsedQuery {
  const parsed = parseSearchQuery(text);
  if (!parsed.ok) throw new Error(`Invalid fixture query: ${text}`);
  return parsed.value;
}

async function openIndex() {
  sequence += 1;
  const name = `posting-index-test-${sequence}`;
  const db = await new IndexDatabase(name).open();
  const writer = new IndexMutationWriter(db);
  await writer.setIndexStrategy('ngram');
  await writer.rebuildPostings();
  return {
    db,
    writer,
    reader: new IndexedDbIndexReader(db),
    async close() {
      db.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error('delete_failed'));
        request.onblocked = () => reject(new Error('delete_blocked'));
      });
    },
  };
}

async function collectCandidates(
  reader: IndexedDbIndexReader,
  parsed: ParsedQuery,
  mode: SearchMode = 'normalized',
): Promise<readonly StoredDocument[]> {
  const candidates: StoredDocument[] = [];
  for await (const batch of reader.iterateCandidates(parsed, mode)) candidates.push(...batch);
  return candidates;
}

async function collectLiteralMatches(reader: IndexedDbIndexReader, parsed: ParsedQuery) {
  const candidates = await collectCandidates(reader, parsed, 'literal');
  return candidates.filter((item) => matchDocument(item, parsed, EMPTY_FILTERS, 'literal'));
}

describe('persistent posting index', () => {
  it('reuses working bitmaps while leaving shared postings intact across AND and OR', () => {
    const evens = Array.from({ length: 2048 }, (_, i) => i * 2);
    const thirds = Array.from({ length: 1366 }, (_, i) => i * 3);
    const shared = offsetsFromSorted(evens);
    const other = offsetsFromSorted(thirds);
    const hits = new PostingAccumulator(shared);
    hits.intersect(other);
    const scratch = hits.value;
    expect(scratch).not.toBe(shared);
    expect(Array.from(offsetsInOrder(scratch))).toEqual(evens.filter((n) => n % 3 === 0));
    hits.union(other);
    expect(hits.value).toBe(scratch);
    hits.union(Uint16Array.of(1, 31, 4095));
    expect(hits.value).toBe(scratch);
    hits.intersect(Uint16Array.of(1, 2, 31, 4095));
    expect(Array.from(hits.value)).toEqual([1, 31, 4095]);
    expect(Array.from(offsetsInOrder(shared))).toEqual(evens);
    expect(Array.from(offsetsInOrder(other))).toEqual(thirds);
    const variants = new PostingAccumulator(Uint16Array.of(1, 31));
    variants.union(shared);
    const merged = variants.value;
    variants.union(other);
    expect(variants.value).toBe(merged);
    expect(Array.from(offsetsInOrder(merged))).toEqual(
      [...new Set([...evens, ...thirds, 1, 31])].sort((a, b) => a - b),
    );
    expect(Array.from(offsetsInOrder(shared))).toEqual(evens);
  });

  it('reuses sorted headers until a concurrent edit changes the saved version', async () => {
    const index = await openIndex();
    try {
      const rows = Array.from({ length: 102 }, (_, i) =>
        stored(i + 1, { subject: '会議', bodyTexts: ['資料'], overrides: { isRead: i === 1 } }),
      );
      await index.writer.upsertHeadersBatch(rows.map((item) => ({ item })));
      const meta = await index.reader.readMeta();
      const scan = index.reader.iterateRanked(
        query('会議'),
        'normalized',
        { ...EMPTY_FILTERS, isRead: false },
        new Set(['folder-a']),
        [],
        meta,
        () => false,
      );
      const first = await scan.next();
      if (first.done) throw new Error('expected first batch');
      expect(first.value.map((row) => row.document.docNo)).toEqual(
        Array.from({ length: 100 }, (_, i) => 102 - i),
      );
      const last = rows[0];
      if (!last) throw new Error('missing fixture');
      expect(
        await index.writer.upsertFlags(
          { ...last.document, version: 2, isRead: true },
          1,
          meta.scopeRevision,
        ),
      ).toBe(true);
      const initiallyRead = rows[1];
      if (!initiallyRead) throw new Error('missing fixture');
      expect(
        await index.writer.upsertFlags(
          { ...initiallyRead.document, version: 2, isRead: false },
          1,
          meta.scopeRevision,
        ),
      ).toBe(true);
      const next = await scan.next();
      if (next.done) throw new Error('expected remaining unread document');
      expect(next.value.map((row) => row.document.docNo)).toEqual([2]);
      expect((await scan.next()).done).toBe(true);
    } finally {
      await index.close();
    }
  });

  it('unions sender and recipient postings, then verifies exclusions and whole addresses', async () => {
    const index = await openIndex();
    const box = (address: string) => ({ headerText: address, displayName: null, address });
    const target = 'staff@example.test';
    const rows = [
      stored(1, { subject: '計画', bodyTexts: ['手動'], overrides: { fromValues: [box(target)] } }),
      stored(2, {
        subject: '計画',
        bodyTexts: ['自動通知'],
        overrides: { toValues: [box(target)] },
      }),
      stored(3, {
        subject: '計画',
        bodyTexts: [target],
        overrides: { fromValues: [box('a' + target)] },
      }),
      stored(4, { subject: '　', bodyTexts: ['このメールは無題'] }),
    ];
    try {
      for (const row of rows) await index.writer.upsert(row);
      for (const [text, expected] of [
        ['相手：' + target, [1, 2]],
        ['相手：' + target + ' 除外：通知', [1]],
        ['件名：計画 差出人除外：staff', [2]],
        ['件名状態：無題', [4]],
        ['計画 除外：staff', []],
        ['除外：自動通知', [1, 3, 4]],
      ] as const) {
        const parsed = query(text);
        const found = [];
        for await (const batch of index.reader.iterateRanked(
          parsed,
          'normalized',
          EMPTY_FILTERS,
          new Set(['folder-a']),
          [],
          await index.reader.readMeta(),
          () => false,
        )) {
          for (const row of batch)
            if (matchDocument(row, parsed, EMPTY_FILTERS, 'normalized'))
              found.push(row.document.docNo);
        }
        expect(found.sort()).toEqual(expected);
      }
    } finally {
      await index.close();
    }
  });

  it('finds v4 wave-dash posting keys and keeps the literal spelling distinct', async () => {
    const index = await openIndex();
    try {
      const text = '10時〜12時';
      const row = stored(1, { bodyTexts: [text] });
      await index.writer.upsert({
        ...row,
        content: {
          ...row.content,
          normalizationVersion: NORMALIZATION_VERSION,
          values: row.content.values.map((v) => ({ ...v, normalizedText: text })),
        },
      });
      const postings = index.db.transaction('postings').objectStore('postings');
      expect(await requestValue(postings.getKey([1, '時〜', 0]))).toBeDefined();
      for (const spelling of [text, '10時~12時', '10時～12時']) {
        const parsed = query(spelling);
        expect(
          (await collectCandidates(index.reader, parsed)).map((v) => v.document.docNo),
        ).toEqual([1]);
        expect(await collectLiteralMatches(index.reader, parsed)).toHaveLength(
          spelling === text ? 1 : 0,
        );
      }
    } finally {
      await index.close();
    }
  });

  it('finds both spellings on version 3 postings and keeps literal searches distinct', async () => {
    const index = await openIndex();
    try {
      for (const [i, text] of ['學會', '学会'].entries()) {
        const row = stored(i + 1, { bodyTexts: [text] });
        await index.writer.upsert({
          ...row,
          content: {
            ...row.content,
            normalizationVersion: 3,
            values: row.content.values.map((v) => ({ ...v, normalizedText: text })),
          },
        });
      }
      for (const term of ['學會', '学会']) {
        const parsed = query('本文：' + term);
        const normalized = await collectCandidates(index.reader, parsed, 'normalized');
        expect(normalized.map((x) => x.document.docNo).sort()).toEqual([1, 2]);
        expect(normalized.every((x) => matchDocument(x, parsed, EMPTY_FILTERS, 'normalized'))).toBe(
          true,
        );
        expect(
          (await collectLiteralMatches(index.reader, parsed)).map(
            (x) => x.content.values[0]?.literalText,
          ),
        ).toEqual([term]);
      }
    } finally {
      await index.close();
    }
  });

  it('searches mixed kana using existing normalized postings and exact final matches', async () => {
    const index = await openIndex();
    try {
      const rows = [
        'がいど',
        'ガイド',
        'ｶﾞいﾄﾞ',
        'がイど',
        'かいと',
        'がい・いど',
        'がいドー',
        'がぃど',
        'ガイ',
        'さゝき',
      ].map((text, i) => stored(i + 1, { bodyTexts: [text] }));
      for (const row of rows) await index.writer.upsert(row);
      const cases: readonly [string, SearchMode, readonly number[]][] = [
        ['本文：がいど', 'kana', [1, 2, 3, 4, 7]],
        ['本文：ガイド', 'kana', [1, 2, 3, 4, 7]],
        ['本文：がいど', 'normalized', [1]],
        ['本文：ガイド', 'literal', [2]],
        ['件名：がいど', 'kana', []],
        ['本文：ヽ', 'kana', [10]],
        ['本文：がいどー', 'kana', [7]],
      ];
      for (const [text, mode, expected] of cases) {
        const parsed = query(text);
        const candidates = await collectCandidates(index.reader, parsed, mode);
        for (const inputs of [rows, candidates]) {
          const result = inputs.filter((row) => matchDocument(row, parsed, EMPTY_FILTERS, mode));
          expect(result.map((row) => row.document.docNo)).toEqual(expected);
        }
      }
    } finally {
      await index.close();
    }
  });

  it('filters ngram candidate headers before reading bodies and preserves final results', async () => {
    const index = await openIndex();
    try {
      const rows = [
        stored(1, { bodyTexts: ['needle'], overrides: { folderKey: 'excluded' } }),
        stored(2, { bodyTexts: ['needle'], overrides: { sentAtMs: 1 } }),
        stored(3, { bodyTexts: ['needle'], overrides: { hasAttachments: null } }),
        stored(4, { bodyTexts: ['needle'], overrides: { isRead: true } }),
        stored(5, { bodyTexts: ['needle'], overrides: { isFlagged: true } }),
        stored(6, { bodyTexts: ['needle'] }),
        stored(7, { bodyTexts: ['needle'], overrides: { sentAtMs: null } }),
      ];
      for (const row of rows) await index.writer.upsert(row);
      const queries = [
        query('needle'),
        query('needle after:1970-01-02'),
        query('needle before:1970-01-02'),
      ];
      const conditions: SearchFilters[] = [
        EMPTY_FILTERS,
        {
          ...EMPTY_FILTERS,
          folderKeys: ['folder-a'],
          fromInclusiveMs: 2,
          hasAttachments: false,
          isRead: false,
          isFlagged: false,
        },
        { ...EMPTY_FILTERS, hasAttachments: true },
      ];
      const selected = new Set(['folder-a']);
      for (const parsed of queries)
        for (const filters of conditions) {
          const expected = new LinearSearchEngine().search(
            rows.filter((row) => selected.has(row.document.folderKey)),
            parsed,
            filters,
          );
          const contents: (IDBValidKey | IDBKeyRange)[] = [];
          const get = IDBObjectStore.prototype.get;
          const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
            this: IDBObjectStore,
            key: IDBValidKey | IDBKeyRange,
          ) {
            if (this.name === 'documentContents') contents.push(key);
            return get.call(this, key);
          });
          const candidates: StoredDocument[] = [];
          try {
            for await (const batch of index.reader.iterateCandidates(
              parsed,
              'normalized',
              filters,
              selected,
            ))
              candidates.push(...batch);
          } finally {
            spy.mockRestore();
          }
          const actual = new LinearSearchEngine().search(candidates, parsed, filters);
          expect(actual.map((row) => row.document.docId)).toEqual(
            expected.map((row) => row.document.docId),
          );
          expect(contents).toHaveLength(expected.length);
        }
    } finally {
      await index.close();
    }
  });

  it('searches extended variant groups from legacy cached bodies in normalized and literal modes', async () => {
    for (const group of KANJI_VARIANT_GROUPS) {
      const canonical = new Set(Array.from(group, (form) => normalizeText(form)));
      expect(canonical.size).toBe(1);
    }
    const index = await openIndex();
    try {
      await index.writer.setIndexStrategy('text');
      let no = 1;
      const groups: { forms: string[]; numbers: number[] }[] = [];
      for (const group of KANJI_VARIANT_GROUPS.slice(0, 3)) {
        const forms = Array.from(group);
        const numbers: number[] = [];
        for (const form of forms) {
          const row = stored(no, { bodyTexts: [form] });
          await index.writer.upsert({
            ...row,
            content: {
              ...row.content,
              normalizationVersion: 1,
              values: row.content.values.map((value) => ({
                ...value,
                normalizedText: value.literalText.normalize('NFKC').toLowerCase(),
              })),
            },
          });
          numbers.push(no++);
        }
        groups.push({ forms, numbers });
      }
      await index.writer.setIndexStrategy('ngram');
      await index.writer.rebuildPostings();
      for (const group of groups)
        for (const [offset, form] of group.forms.entries()) {
          expect(
            (await collectCandidates(index.reader, query(form))).map((row) => row.document.docNo),
          ).toEqual(group.numbers);
          expect(
            (await collectLiteralMatches(index.reader, query(form))).map(
              (row) => row.document.docNo,
            ),
          ).toEqual([group.numbers[offset]]);
        }
    } finally {
      await index.close();
    }
  });

  it('rebuilds variant candidates from legacy text without changing original bodies', async () => {
    const index = await openIndex();
    try {
      const names = ['斎藤', '齋藤', '斉藤', '齊藤'];
      for (const [offset, name] of names.entries()) {
        const item = stored(offset + 1, { bodyTexts: [name] });
        const legacy = {
          ...item,
          content: {
            ...item.content,
            values: item.content.values.map((value) => ({
              ...value,
              normalizedText: value.literalText,
            })),
          },
        };
        await index.writer.upsert(legacy);
      }
      // 更新前の完成索引には版番号がない。新しい検索仕様では再構築する。
      const oldMeta = await index.reader.readMeta();
      const legacyMeta = { ...oldMeta } as Record<string, unknown>;
      delete legacyMeta.postingsNormalizationVersion;
      const tx = index.db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(legacyMeta, 'index');
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(new Error('aborted'));
      });
      await index.writer.setIndexStrategy('ngram');
      expect((await index.reader.readMeta()).postingsBuild).toMatchObject({ processed: 0 });
      await index.writer.rebuildPostings();
      expect((await index.reader.readMeta()).postingsNormalizationVersion).toBe(
        NORMALIZATION_VERSION,
      );
      for (const name of names) {
        const candidates = await collectCandidates(index.reader, query(name));
        expect(
          candidates
            .filter((item) => matchDocument(item, query(name), EMPTY_FILTERS, 'normalized'))
            .map((item) => item.document.docNo),
        ).toEqual([1, 2, 3, 4]);
        expect(
          (await collectLiteralMatches(index.reader, query(name))).map(
            (item) => item.document.docNo,
          ),
        ).toEqual([names.indexOf(name) + 1]);
      }
      expect(
        (await index.reader.getDocument('posting-doc-2'))?.content.values[0]?.literalText,
      ).toBe('齋藤');
    } finally {
      await index.close();
    }
  });

  it('indexes width-normalized text and preserves literal-mode distinctions', async () => {
    const index = await openIndex();
    try {
      await index.writer.upsert(stored(1, { subject: 'ＡＢＣ ｶﾞｲﾄﾞ' }));
      await index.writer.upsert(stored(2, { subject: 'ABC guide' }));
      const abc = query('ABC');
      expect(
        (await collectCandidates(index.reader, abc, 'normalized')).map(
          (item) => item.document.docNo,
        ),
      ).toEqual([1, 2]);
      expect(
        (await collectLiteralMatches(index.reader, abc)).map((item) => item.document.docNo),
      ).toEqual([2]);
      const katakana = query('ガイド');
      expect(
        (await collectCandidates(index.reader, katakana, 'normalized')).map(
          (item) => item.document.docNo,
        ),
      ).toEqual([1]);
      expect(await collectLiteralMatches(index.reader, katakana)).toEqual([]);
    } finally {
      await index.close();
    }
  });

  it('creates a candidate superset while final substring matching rejects gram and field-boundary false positives', async () => {
    const index = await openIndex();
    try {
      const falseOrder = stored(1, { bodyTexts: ['会議の案内。議資料という語。資料を送付'] });
      const splitValues = stored(2, { bodyTexts: ['会', '議'] });
      const splitFields = stored(3, {
        subject: '会',
        overrides: {},
        bodyTexts: ['議'],
      });
      const actual = stored(4, { bodyTexts: ['会議資料'] });
      const items = [falseOrder, splitValues, splitFields, actual];
      for (const item of items) await index.writer.upsert(item);

      const parsed = query('会議資料');
      const candidates = await collectCandidates(index.reader, parsed);
      const candidateIds = candidates.map((item) => item.document.docId);
      expect(candidateIds).toContain('posting-doc-1');
      expect(candidateIds).toContain('posting-doc-4');
      expect(candidateIds).not.toContain('posting-doc-2');
      expect(candidateIds).not.toContain('posting-doc-3');
      expect(
        candidates
          .filter((item) => matchDocument(item, parsed, EMPTY_FILTERS, 'normalized'))
          .map((item) => item.document.docId),
      ).toEqual(['posting-doc-4']);

      const expectedLinear = new LinearSearchEngine()
        .search(items, parsed, EMPTY_FILTERS)
        .map((item) => item.document.docId);
      expect(expectedLinear).toEqual(['posting-doc-4']);
    } finally {
      await index.close();
    }
  });

  it('replaces and removes old grams in the same document update', async () => {
    const index = await openIndex();
    try {
      expect(await index.writer.upsert(stored(1, { subject: 'oldneedle' }))).toBe(true);
      const old = await index.reader.getDocument('posting-doc-1');
      expect(old).toBeDefined();
      if (!old) return;
      const replacement = stored(1, {
        subject: 'newneedle',
        overrides: { docId: old.document.docId, version: 2 },
      });
      expect(await index.writer.upsert(replacement, 1)).toBe(true);
      expect(await collectCandidates(index.reader, query('oldneedle'))).toEqual([]);
      expect(
        (await collectCandidates(index.reader, query('newneedle'))).map(
          (item) => item.document.docId,
        ),
      ).toEqual(['posting-doc-1']);

      await index.writer.remove(['posting-doc-1']);
      expect(await collectCandidates(index.reader, query('newneedle'))).toEqual([]);
    } finally {
      await index.close();
    }
  });

  it('starts later shards with the rarest observed gram and preserves per-term aliases', async () => {
    const index = await openIndex();
    try {
      for (const [docNo, subject] of [
        [1, '東京大学 装置校正'],
        [2, '東京大学 装置校'],
        [3, '東京大学 装置'],
        [4097, '東京大学 装置'],
        [8193, '東京大学'],
      ] as const)
        await index.writer.upsert(stored(docNo, { subject }));
      const get = IDBObjectStore.prototype.get;
      const secondShard: string[] = [];
      const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
        this: IDBObjectStore,
        key: IDBValidKey | IDBKeyRange,
      ) {
        if (this.name === 'postings' && Array.isArray(key) && key[2] === 1)
          secondShard.push(String(key[1]));
        return get.call(this, key);
      });
      try {
        const numbers: number[] = [];
        const aliases = new Map([[2, new Map([[1, [8193]]])]]);
        for await (const batch of candidateNumbers(
          index.db,
          query('東京大学 装置校正'),
          'normalized',
          aliases,
        ))
          numbers.push(...batch);
        expect(numbers).toEqual([1, 8193]);
        expect(secondShard).toEqual(['校正']);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await index.close();
    }
  });

  it('stores frequent grams as bitmaps and offsets within 4096-document shards', async () => {
    const index = await openIndex();
    try {
      for (let docNo = 1; docNo <= 256; docNo += 1)
        expect(await index.writer.upsert(stored(docNo, { subject: 'x' }))).toBe(true);
      expect(await index.writer.upsert(stored(4097, { subject: 'x' }))).toBe(true);
      const tx = index.db.transaction('postings');
      const read = (shard: number) =>
        new Promise<{ offsets: Uint16Array | Uint32Array }>((resolve, reject) => {
          const request = tx.objectStore('postings').get([1, 'x', shard]);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error('posting_read_failed'));
        });
      const [first, second] = await Promise.all([read(0), read(1)]);
      expect(first.offsets).toBeInstanceOf(Uint32Array);
      expect(first.offsets).toHaveLength(128);
      expect([...first.offsets.slice(0, 8)]).toEqual(Array(8).fill(0xffff_ffff));
      expect(first.offsets[8]).toBe(0);
      expect(second.offsets).toBeInstanceOf(Uint16Array);
      expect([...second.offsets]).toEqual([0]);

      const batches: number[] = [];
      for await (const batch of index.reader.iterateCandidates(query('x'), 'normalized')) {
        batches.push(batch.length);
      }
      expect(batches).toEqual([100, 100, 56, 1]);
    } finally {
      await index.close();
    }
  });

  it('rolls back postings when the document transaction aborts on a unique-key collision', async () => {
    const index = await openIndex();
    try {
      expect(await index.writer.upsert(stored(1, { subject: 'kept' }))).toBe(true);
      const duplicate = stored(2, {
        subject: 'orphan',
        overrides: { docId: 'orphan-doc', docNo: 1 },
      });
      const matchingContent: StoredDocument = {
        ...duplicate,
        content: { ...duplicate.content, docNo: 1 },
      };
      await expect(index.writer.upsert(matchingContent)).rejects.toThrow();
      expect(await collectCandidates(index.reader, query('orphan'))).toEqual([]);
      expect(
        (await collectCandidates(index.reader, query('kept'))).map((item) => item.document.docId),
      ).toEqual(['posting-doc-1']);
    } finally {
      await index.close();
    }
  });

  it('aborts every write if a malformed posting is found midway through a replacement', async () => {
    const index = await openIndex();
    try {
      expect(await index.writer.upsert(stored(1, { subject: 'old' }))).toBe(true);
      const revisionBeforeFailure = (await index.reader.readMeta()).revision;
      const corrupt = index.db.transaction('postings', 'readwrite');
      const corrupted = new Promise<void>((resolve, reject) => {
        const request = corrupt.objectStore('postings').get([1, 'ld', 0]);
        request.onsuccess = () => {
          const record = request.result as {
            generation: number;
            mode: string;
            field: string;
            gram: string;
            shardNo: number;
          };
          corrupt.objectStore('postings').put({ ...record, offsets: new Uint32Array([0]) });
        };
        request.onerror = () => reject(request.error ?? new Error('posting_read_failed'));
        corrupt.oncomplete = () => resolve();
        corrupt.onabort = () => reject(corrupt.error ?? new Error('posting_corruption_aborted'));
      });
      await corrupted;

      await expect(
        index.writer.upsert(stored(1, { subject: 'new', overrides: { version: 2 } }), 1),
      ).rejects.toThrow('posting_record_invalid');
      expect((await index.reader.getDocument('posting-doc-1'))?.document.subject).toBe('old');
      expect((await index.reader.readMeta()).revision).toBe(revisionBeforeFailure);

      const tx = index.db.transaction('postings');
      const firstGram = await new Promise<{ offsets: Uint16Array }>((resolve, reject) => {
        const request = tx.objectStore('postings').get([1, 'o', 0]);
        request.onsuccess = () => resolve(request.result as { offsets: Uint16Array });
        request.onerror = () => reject(request.error ?? new Error('posting_read_failed'));
      });
      expect([...firstGram.offsets]).toEqual([0]);
    } finally {
      await index.close();
    }
  });
});

it('combines per-term alias and posting matches without losing field boundaries or literal case', async () => {
  const index = await openIndex();
  try {
    const mailbox = {
      headerText: 'BOX@EXAMPLE.TEST',
      address: 'BOX@EXAMPLE.TEST',
      displayName: null,
    };
    const contacts = [
      { contactId: 'alias', names: ['髙崎 Alias'], addresses: [' box@example.test '] },
    ];
    const docs = [
      stored(1, { bodyTexts: ['対象'], overrides: { fromValues: [mailbox] } }),
      stored(2, { bodyTexts: ['対象'], overrides: { toValues: [mailbox] } }),
      stored(3, { subject: '高崎', bodyTexts: ['対象'] }),
      stored(4, { overrides: { fromValues: [mailbox] } }),
    ];
    for (const row of docs) await index.writer.upsert(row);
    const meta = await index.reader.readMeta();
    for (const mode of ['normalized', 'literal'] as const) {
      for (const text of [
        '高崎 body:対象',
        'from:Alias body:対象',
        'to:Alias',
        'from:alias',
        'subject:Alias',
      ]) {
        const parsed = query(text);
        const observed = [];
        for await (const batch of index.reader.iterateRanked(
          parsed,
          mode,
          EMPTY_FILTERS,
          new Set(['folder-a']),
          contacts,
          meta,
          () => false,
        )) {
          for (const row of batch)
            if (matchDocument(row, parsed, EMPTY_FILTERS, mode, contacts))
              observed.push(row.document.docNo);
        }
        const expected = docs
          .filter((row) => matchDocument(row, parsed, EMPTY_FILTERS, mode, contacts))
          .map((row) => row.document.docNo);
        expect(observed.sort()).toEqual(expected.sort());
      }
    }
  } finally {
    await index.close();
  }
});

it('returns the newest 50 without a preview for a fast scan, including tied dates and updates', async () => {
  const index = await openIndex();
  try {
    const folder = { folderKey: 'folder-a', name: 'A', accountName: 'A', isSelected: true };
    await index.writer.replaceScope([folder]);
    const rows = Array.from({ length: 112 }, (_, i) =>
      stored(i + 1, { subject: '公開試験', overrides: { sentAtMs: i % 13 === 0 ? null : i % 7 } }),
    );
    for (const row of rows) await index.writer.upsert(row);
    const { SearchWorkerHost } = await import('../../../src/workers/search-worker-host');
    const replies: { type: string; payload: unknown }[] = [];
    const host = new SearchWorkerHost(
      index.reader,
      (r) => replies.push(r),
      () => 0,
      () => crypto.randomUUID(),
      async () => {},
    );
    const request = {
      version: 1,
      requestId: 'preview',
      type: 'search.start',
      payload: {
        text: '公開',
        mode: 'normalized',
        filters: EMPTY_FILTERS,
        useContacts: true,
        preview: true,
      },
    };
    for (let pass = 0; pass < 2; pass++) {
      await host.handle(request);
      const pages = replies.filter((r) => r.type === 'search.preview' || r.type === 'search.page');
      expect(pages.map((p) => p.type)).toEqual(['search.page']);
      const expected = [...rows]
        .sort(
          (a, b) =>
            (b.document.sentAtMs ?? -Infinity) - (a.document.sentAtMs ?? -Infinity) ||
            a.document.docNo - b.document.docNo,
        )
        .slice(0, 50)
        .map((r) => r.document.docId);
      for (const page of pages)
        expect((page.payload as { hits: { docId: string }[] }).hits.map((h) => h.docId)).toEqual(
          expected,
        );
      expect(pages[0]?.payload).toMatchObject({ total: rows.length });
      if (pass === 0) {
        const extra = stored(113, { subject: '公開', overrides: { sentAtMs: 99 } });
        rows.push(extra);
        await index.writer.upsert(extra);
        replies.length = 0;
      }
    }
    host.dispose();
  } finally {
    await index.close();
  }
});

it('reads the date index across updates without scanning all headers or loading bodies at the headers retention level', async () => {
  const index = await openIndex();
  try {
    const folder = { folderKey: 'folder-a', name: 'A', accountName: 'A', isSelected: true };
    await index.writer.replaceScope([folder], 'headers');
    const row = stored(1, { subject: 'ＡＢＣ', overrides: { sentAtMs: 5 } });
    await index.writer.upsert(row);
    await index.writer.upsert(stored(2, { overrides: { sentAtMs: 2 } }));
    const scans = vi.spyOn(index.reader, 'iterateHeaders');
    const storesRead = new Set<string>();
    const get = IDBObjectStore.prototype.get;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key,
    ) {
      storesRead.add(this.name);
      return get.call(this, key);
    });
    async function ordered() {
      const result: number[] = [];
      for await (const batch of index.reader.iterateRanked(
        query(''),
        'normalized',
        EMPTY_FILTERS,
        new Set(['folder-a']),
        [],
        await index.reader.readMeta(),
        () => false,
      )) {
        for (const item of batch) {
          result.push(item.document.docNo);
          if (item.document.docNo === 1)
            expect(matchDocument(item, query('件名：abc'), EMPTY_FILTERS, 'normalized')).toBe(true);
        }
      }
      return result;
    }
    expect(await ordered()).toEqual([1, 2]);
    expect(storesRead.has('meta')).toBe(true);
    expect(storesRead.has('documentContents')).toBe(false);
    const meta = await index.reader.readMeta();
    expect(
      await index.writer.upsertFlags(
        { ...row.document, isFlagged: true, version: 2 },
        1,
        meta.scopeRevision,
      ),
    ).toBe(true);
    expect(await ordered()).toEqual([1, 2]);
    expect(scans).not.toHaveBeenCalled();
    await index.writer.upsert(stored(2, { overrides: { version: 2, sentAtMs: 6 } }), 1);
    expect(await ordered()).toEqual([2, 1]);
    await index.writer.remove(['posting-doc-2']);
    expect(await ordered()).toEqual([1]);
    expect(scans).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await index.close();
  }
});

it('counts a message only once when its timestamp moves into a later scan batch', async () => {
  const index = await openIndex();
  try {
    await index.writer.replaceScope(
      [{ folderKey: 'folder-a', name: 'A', accountName: 'A', isSelected: true }],
      'headers',
    );
    for (let i = 1; i <= 105; i++)
      await index.writer.upsert(stored(i, { overrides: { sentAtMs: i } }));
    const stream = index.reader.iterateRanked(
      query(''),
      'normalized',
      EMPTY_FILTERS,
      new Set(['folder-a']),
      [],
      await index.reader.readMeta(),
      () => false,
    );
    const first = await stream.next();
    if (first.done) throw new Error('missing first batch');
    const ids = first.value.map((row) => row.document.docNo);
    expect(ids[0]).toBe(105);
    await index.writer.upsert(stored(105, { overrides: { sentAtMs: 0, version: 2 } }), 1);
    for await (const batch of stream) for (const row of batch) ids.push(row.document.docNo);
    expect(ids).toEqual(Array.from({ length: 105 }, (_, i) => 105 - i));
  } finally {
    await index.close();
  }
});

it('invalidates cached address-book results after clearing contacts while header searches remain pageable', async () => {
  const index = await openIndex();
  try {
    await index.writer.replaceScope([
      { folderKey: 'folder-a', name: 'Inbox', accountName: 'Account', isSelected: true },
    ]);
    await index.writer.replaceContacts([
      { contactId: 'c', names: ['連絡先の別名'], addresses: ['contact@example.invalid'] },
    ]);
    const afterInsert = await index.reader.readMeta();
    expect(afterInsert.contactsRevision).toBe(1);
    await index.writer.upsert(
      stored(1, {
        subject: '件名の語句',
        overrides: {
          fromValues: [
            {
              address: 'contact@example.invalid',
              headerText: 'contact@example.invalid',
              displayName: null,
            },
          ],
        },
      }),
    );
    expect((await index.reader.readMeta()).contactsRevision).toBe(afterInsert.contactsRevision);
    const { SearchWorkerHost } = await import('../../../src/workers/search-worker-host');
    function scenario(text: string) {
      const stream: { type: string; payload: unknown }[] = [];
      return {
        host: new SearchWorkerHost(
          index.reader,
          (r) => stream.push(r),
          Date.now,
          () => 'token',
        ),
        stream,
        request: {
          version: 1,
          requestId: 'lookup',
          type: 'search.start',
          payload: { text, mode: 'normalized', filters: EMPTY_FILTERS, useContacts: true },
        },
      };
    }
    const alias = scenario('相手：連絡先の別名');
    const header = scenario('件名：件名の語句');
    const scenarios = [alias, header];
    for (const q of scenarios) {
      await q.host.handle(q.request);
      expect(q.stream.at(-1)).toMatchObject({ type: 'search.page', payload: { total: 1 } });
    }
    await index.writer.replaceContacts([]);
    expect((await index.reader.readMeta()).contactsRevision).toBe(2);
    const goto = {
      version: 1,
      requestId: 'lookup',
      type: 'search.goto',
      payload: { cursor: 'token', pageIndex: 0 },
    };
    for (const q of scenarios) await q.host.handle(goto);
    expect(alias.stream.at(-1)?.type).toBe('search.stale');
    expect(header.stream.at(-1)).toMatchObject({ type: 'search.page', payload: { total: 1 } });
    await alias.host.handle(goto);
    expect(alias.stream.at(-1)).toMatchObject({
      type: 'search.failed',
      payload: { code: 'cursor_expired' },
    });
    await alias.host.handle(alias.request);
    expect(alias.stream.at(-1)).toMatchObject({ type: 'search.page', payload: { total: 0 } });
    await index.writer.changeAlias({ kind: 'surface', target: '受付', reading: 'うけつけ' }, false);
    expect((await index.reader.readMeta()).aliasesRevision).toBe(1);
    expect((await index.reader.readMeta()).contactsRevision).toBe(2);
    await header.host.handle(goto);
    expect(header.stream.at(-1)?.type).toBe('search.stale');
    for (const q of scenarios) q.host.dispose();
  } finally {
    await index.close();
  }
});

it('finds romaji across separate headers and original ASCII text through the ranked index', async () => {
  const index = await openIndex();
  const { SearchWorkerHost } = await import('../../../src/workers/search-worker-host');
  const response = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response('田中\tタナカ\n見積\tミツモリ\n'));
  try {
    await index.writer.replaceScope([
      { folderKey: 'folder-a', name: 'Inbox', accountName: 'A', isSelected: true },
    ]);
    const name = {
      headerText: '田中 <a@example.org>',
      displayName: '田中',
      address: 'a@example.org',
    };
    await index.writer.upsert(stored(1, { subject: '見積書', overrides: { fromValues: [name] } }));
    await index.writer.upsert(stored(2, { subject: 'ASCII', bodyTexts: ['tanaka mitumo'] }));
    await index.writer.upsert(stored(3, { subject: 'お知らせ', bodyTexts: ['田中の見積'] }));
    await index.writer.upsert(stored(4, { subject: 'お知らせ', overrides: { toValues: [name] } }));
    await index.writer.backfillHeaderReadings();
    const replies: { type: string; payload: unknown }[] = [];
    const host = new SearchWorkerHost(
      index.reader,
      (reply) => replies.push(reply),
      () => 0,
      () => crypto.randomUUID(),
      async () => {},
    );
    const search = async (
      text: string,
      romaji: boolean,
      mode = 'normalized',
      filters: SearchFilters = EMPTY_FILTERS,
    ) => {
      await host.handle({
        version: 1,
        type: 'search.start',
        requestId: 'lookup',
        payload: { text, mode, filters, romaji, useContacts: false },
      });
      expect(replies.at(-1)?.type).toBe('search.page');
      return replies.at(-1)?.payload;
    };
    expect(await search('tanaka mitumo', true)).toMatchObject({
      total: 2,
      hits: [
        { docId: 'posting-doc-2' },
        {
          docId: 'posting-doc-1',
          subjectHighlights: [{ startUtf16: 0, endUtf16: 2 }],
          fromHighlights: [{ startUtf16: 0, endUtf16: 2 }],
        },
      ],
    });
    expect(await search('宛先：tanaka', true)).toMatchObject({
      total: 1,
      hits: [{ docId: 'posting-doc-4', matchDetails: ['宛先：田中'] }],
    });
    expect(await search('本文：tanaka', true)).toMatchObject({
      total: 1,
      hits: [{ docId: 'posting-doc-2' }],
    });
    expect(await search('tanaka mitumo', false)).toMatchObject({ total: 1 });
    expect(await search('tanaka mitumo', true, 'literal')).toMatchObject({ total: 1 });
    expect(
      await search('tanaka', true, 'normalized', { ...EMPTY_FILTERS, targetFields: ['subject'] }),
    ).toMatchObject({ total: 0 });
    expect(await search('件名：見積 tanaka', true)).toMatchObject({
      total: 1,
      hits: [{ docId: 'posting-doc-1' }],
    });
    expect(response).toHaveBeenCalledTimes(1);
    host.dispose();
  } finally {
    response.mockRestore();
    await index.close();
  }
});

describe('quoted mail headers', () => {
  const address = 'alice@example.test';
  const search = query('本文：' + address);
  it('filters quoted client headers from normal and kana search and preserves literal matches after storage', async () => {
    const { performIndexWork } = await import('../../../src/workers/index-work');
    const { createResultPresentation } = await import('../../../src/search/result-snippet');
    const formats = [
      '<div class="moz-cite-prefix">Alice &lt;alice@example.test&gt;</div>',
      '<table class="moz-email-headers-table"><tr><td>From:</td><td>alice@example.test</td></tr></table>',
      '<div class="gmail_attr">Alice &lt;alice@example.test&gt;</div>',
      '<div id="divRplyFwdMsg"><b>From:</b> alice@example.test</div>',
    ];
    const index = await openIndex();
    try {
      for (const [i, html] of formats.entries()) {
        const mime = {
          contentType: 'text/html',
          body: html + '<blockquote>明日の会議は15時からです</blockquote>',
        };
        const { values } = await performIndexWork({ type: 'mime', mime });
        const original = stored(i + 1);
        await index.writer.upsert({ ...original, content: { ...original.content, values } });
      }
      for (const mode of ['normalized', 'kana'] as const) {
        for (const parsed of [search, query(address)])
          expect(await collectCandidates(index.reader, parsed, mode)).toHaveLength(0);
        const meeting = query('本文：会議');
        const hits = await collectCandidates(index.reader, meeting, mode);
        expect(hits).toHaveLength(formats.length);
        for (const hit of hits) {
          expect(matchDocument(hit, meeting, EMPTY_FILTERS, mode)).toBe(true);
          expect(matchDocument(hit, search, EMPTY_FILTERS, mode)).toBe(false);
          expect(createResultPresentation(hit, meeting, mode, '').snippet).toBe(
            '明日の会議は15時からです',
          );
        }
      }
      const literalHits = await collectLiteralMatches(index.reader, search);
      expect(literalHits).toHaveLength(formats.length);
      for (const hit of literalHits)
        expect(createResultPresentation(hit, search, 'literal', '').snippet).toContain(address);
    } finally {
      await index.close();
    }
  });

  it('moves pre-upgrade header postings to literal-only lookup when the body is fetched again', async () => {
    const index = await openIndex();
    try {
      const body = '> From: ' + address + '\nOriginal content';
      const previous = stored(1, { bodyTexts: [body] });
      await index.writer.upsert(previous);
      const candidates = await collectCandidates(index.reader, search);
      expect(
        candidates.filter((row) => matchDocument(row, search, EMPTY_FILTERS, 'normalized')),
      ).toHaveLength(0);
      expect(await collectLiteralMatches(index.reader, search)).toHaveLength(1);
      const { performIndexWork } = await import('../../../src/workers/index-work');
      const { values } = await performIndexWork({
        type: 'mime',
        mime: { contentType: 'text/plain', body },
      });
      expect(
        await index.writer.upsert(
          {
            ...previous,
            document: { ...previous.document, version: 2 },
            content: { ...previous.content, values },
          },
          previous.document.version,
        ),
      ).toBe(true);
      expect(await collectCandidates(index.reader, search)).toHaveLength(0);
      expect(await collectLiteralMatches(index.reader, search)).toHaveLength(1);
      await index.writer.rebuildPostings();
      expect(await collectCandidates(index.reader, search)).toHaveLength(0);
      expect(await collectLiteralMatches(index.reader, search)).toHaveLength(1);
    } finally {
      await index.close();
    }
  });

  it.each([
    '-----Original Message-----\r\nFrom: Alice <alice@example.test>\r\nSubject: 資料',
    '---------- Forwarded message ---------\nFrom: Alice <alice@example.test>',
    '----- 元のメッセージ -----\n差出人：alice@example.test\n日時：昨日',
    '-------- 転送メッセージ --------\n差出人: Alice <alice@example.test>',
    '> From: Alice <alice@example.test>',
    '> > 差出人：alice@example.test',
    'On 2026/12/01, Alice <alice@example.test> wrote:',
    'On Tue, Dec 1, 2026, Alice\n<alice@example.test> wrote:',
    '2026年12月1日(火) 12:00 Alice <alice@example.test>:',
    '2026年12月1日 Alice <alice@example.test> さんは書きました：',
    'From: Alice <alice@example.test>\nSent: Tuesday, 1 December 2026\nTo: Bob',
  ])('applies the filter immediately to cached text: %s', (preamble) => {
    const item = stored(1, { bodyTexts: [preamble + '\n> 明日の会議は15時からです'] });
    for (const mode of ['normalized', 'kana'] as const) {
      expect(matchDocument(item, search, EMPTY_FILTERS, mode)).toBe(false);
      expect(matchDocument(item, query(address), EMPTY_FILTERS, mode)).toBe(false);
      expect(matchDocument(item, query('本文：明日の会議'), EMPTY_FILTERS, mode)).toBe(true);
    }
    expect(matchDocument(item, search, EMPTY_FILTERS, 'literal')).toBe(true);
  });
  it('keeps independent sender, address in prose, and a nonquoted From line', async () => {
    const { createResultPresentation } = await import('../../../src/search/result-snippet');
    const body =
      '> From: alice@example.test\n連絡先：alice@example.test まで送ってください\nFrom: 東京〜大阪の出張費について';
    const item = stored(1, { bodyTexts: [body] });
    const view = createResultPresentation(item, search, 'normalized', '');
    expect(matchDocument(item, search, EMPTY_FILTERS, 'normalized')).toBe(true);
    expect(view.snippet).toContain('連絡先：');
    expect(view.snippet).not.toContain('> From:');
    expect(view.snippetHighlights.map((r) => view.snippet.slice(r.startUtf16, r.endUtf16))).toEqual(
      [address],
    );
    expect(matchDocument(item, query('本文：東京'), EMPTY_FILTERS, 'normalized')).toBe(true);
    const sender = stored(2, {
      bodyTexts: ['> From: ' + address],
      overrides: { fromValues: [{ address, displayName: null, headerText: address }] },
    });
    expect(matchDocument(sender, query(address), EMPTY_FILTERS, 'normalized')).toBe(true);
    expect(matchDocument(sender, search, EMPTY_FILTERS, 'normalized')).toBe(false);
  });
});

it('keeps visible body matches at a quote boundary in both indexed backends', async () => {
  const index = await openIndex();
  const sqlite = await sqlite3InitModule();
  const database = new sqlite.oo1.DB(':memory:');
  try {
    const sql = new SqliteIndex(database);
    const row = stored(1, { bodyTexts: ['ｶﾞ', 'ΟΣΑ', 'ワ\u3099', '↔\u0338'] });
    const split = {
      ...row,
      content: {
        ...row.content,
        values: row.content.values.map((v) => ({
          ...v,
          quoteBodyRanges: [v.literalText.length - 1, v.literalText.length],
        })),
      },
    };
    sql.apply([{ id: 1, row: split }]);
    await index.writer.upsert(split);
    const folders = ['folder-a'];
    const meta = await index.reader.readMeta();
    for (const [text, mode] of [
      ['本文：カ', 'normalized'],
      ['か', 'kana'],
      ['わ', 'kana'],
      ['本文：↔', 'normalized'],
      ['ος', 'normalized'],
    ] as const) {
      const parsed = query(text);
      for (const excludeQuotes of [true, false]) {
        const filters: SearchFilters = { ...EMPTY_FILTERS, excludeQuotes, targetFields: ['body'] };
        const seed = prepareSqliteSeed(parsed, mode, filters.targetFields, []);
        const sqliteRows = sql.rows(
          sql.candidates({ query: parsed, filters, folders, ...seed, ascending: true }),
        );
        const idbRows: StoredDocument[] = [];
        for await (const batch of index.reader.iterateRanked(
          parsed,
          mode,
          filters,
          new Set(folders),
          [],
          meta,
          () => false,
        ))
          idbRows.push(...batch);
        for (const rows of [sqliteRows, idbRows]) {
          expect(
            rows
              .filter((r) => matchDocument(r, parsed, filters, mode))
              .map((r) => r.document.docNo),
          ).toEqual(excludeQuotes ? [1] : []);
        }
      }
    }
  } finally {
    database.close();
    await index.close();
  }
});

it('returns the same variant, compound, exclusion, contact and scoped results from FTS5 and postings', async () => {
  const index = await openIndex();
  const sqlite = await sqlite3InitModule();
  const database = new sqlite.oo1.DB(':memory:');
  try {
    const sql = new SqliteIndex(database);
    const rows = [
      stored(1, { subject: '申込 打合せ資料', overrides: { isFlagged: true } }),
      stored(2, { subject: '申し込み 打ち合わせ資料' }),
      stored(3, { subject: '申込み 予定', overrides: { folderKey: 'folder-b' } }),
      stored(4, {
        subject: '議題',
        bodyTexts: ['締切日'],
        overrides: {
          fromValues: [
            {
              headerText: 'support@example.invalid',
              displayName: null,
              address: 'support@example.invalid',
            },
          ],
        },
      }),
      stored(5, { subject: '申込 打合せ資料', overrides: { folderKey: 'other', isFlagged: true } }),
      stored(6, { bodyTexts: ['申込　a+b', 'ﾌﾟﾛﾊﾞｲﾀﾞｰ契約のｻｰﾊﾞ設定'] }),
    ];
    sql.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    for (const row of rows) await index.writer.upsert(row);
    const cases = [
      ['件名：申し込み', 'normalized', [1, 2, 3]],
      ['件名：申シ込ミ', 'kana', [1, 2, 3]],
      ['申込 打ち合わせ資料', 'normalized', [1, 2]],
      ['除外：申し込み', 'normalized', [4]],
      ['本文：締め切り日', 'normalized', [4]],
      ['差出人：申し込み', 'normalized', [4]],
      ['件名：申し込み', 'literal', [2]],
      ['本文：a+b', 'normalized', [6]],
      ['本文：プロバイダ契約のサーバー設定', 'normalized', [6]],
      ['本文：プロバイダ契約のさーばー設定', 'kana', [6]],
    ] as const;
    const folders = ['folder-a', 'folder-b'];
    const meta = await index.reader.readMeta();
    expect(meta.postingsComplete).toBe(true);
    for (const [text, mode, wanted] of cases) {
      const parsed = query(text),
        filters = EMPTY_FILTERS;
      const contacts = text.startsWith('差出人：')
        ? [{ contactId: 'contact', names: ['申込窓口'], addresses: ['support@example.invalid'] }]
        : [];
      const seed = prepareSqliteSeed(parsed, mode, undefined, contacts);
      const sqlIds = sql.candidates({ query: parsed, filters, folders, ...seed, ascending: true });
      expect(sqlIds).not.toContain(5);
      const matches = (row: StoredDocument) => matchDocument(row, parsed, filters, mode, contacts);
      const ids = (found: readonly StoredDocument[]) =>
        found
          .filter(matches)
          .map((r) => r.document.docNo)
          .sort((a, b) => a - b);
      const fallback: StoredDocument[] = [];
      for await (const batch of index.reader.iterateRanked(
        parsed,
        mode,
        filters,
        new Set(folders),
        contacts,
        meta,
        () => false,
      ))
        fallback.push(...batch);
      expect(ids(sql.rows(sqlIds)), text).toEqual(wanted);
      expect(ids(fallback), text).toEqual(wanted);
    }
    const parsed = query('申し込み');
    const flagged = sql.candidates({
      query: parsed,
      filters: { ...EMPTY_FILTERS, isFlagged: true },
      folders,
      ...prepareSqliteSeed(parsed, 'normalized', undefined, []),
      ascending: false,
    });
    expect(flagged).toEqual([1]);
  } finally {
    database.close();
    await index.close();
  }
});

it('resumes a grams upgrade and keeps stale FTS rows searchable while paused', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const store = new SqliteIndex(db);
    const primary = new SqlitePrimary(store);
    primary.initialize(
      { ...INITIAL_META, isPaused: true },
      [
        {
          accountId: 'a',
          accountName: 'a',
          folderKey: 'folder-a',
          name: 'a',
          path: 'a',
          specialUse: [],
          isSelected: true,
        },
      ],
      [],
      [],
    );
    const folder = 'folder-a';
    const oldRow = stored(1, { bodyTexts: ['10時〜12時 䶒藤'] });
    const hit = {
      ...oldRow,
      content: {
        ...oldRow.content,
        normalizationVersion: NORMALIZATION_VERSION,
        values: oldRow.content.values.map((value) => ({
          ...value,
          normalizedText: value.literalText,
        })),
      },
    };
    const other = stored(2, { bodyTexts: ['other'] });
    store.apply([hit, other].map((row) => ({ id: row.document.docNo, row })));
    db.exec("INSERT OR REPLACE INTO grams(rowid,tokens) VALUES(1,'時〜 〜1 䶒藤')");
    const selection = (text: string) => {
      const parsed = query(text);
      return {
        query: parsed,
        filters: EMPTY_FILTERS,
        folders: [folder],
        ascending: true,
        ...prepareSqliteSeed(parsed, 'normalized', undefined, []),
      };
    };
    expect(store.candidates(selection('10時~12時'))).toEqual([]);
    ensureGramsVersion(store);
    expect(store.meta('rebuildCursor')).toBe(0);
    const select = (text: string) =>
      handleSqliteQuery(
        store,
        primary,
        {
          op: 'select',
          revision: INITIAL_META.revision,
          selection: selection(text),
        },
        false,
      );
    expect(select('10時~12時')).toMatchObject({ ids: [1, 2] });
    store.apply(
      store.rows([1]).map((row) => ({ id: row.document.docNo, row })),
      ['rebuildCursor', 1],
    );
    ensureGramsVersion(new SqliteIndex(db));
    expect(store.meta('rebuildCursor')).toBe(1);
    store.apply([{ id: 2, row: other }], ['rebuildCursor', -1]);
    for (const text of ['10時~12時', '10時～12時', '斎藤'])
      expect(select(text)).toMatchObject({ ids: [1] });
    ensureGramsVersion(store);
    expect(store.meta('rebuildCursor')).toBe(-1);
    store.reset(2);
    ensureGramsVersion(store);
    expect(store.meta('rebuildCursor')).toBe(-1);
  } finally {
    db.close();
  }
});

it('bounds FTS seeds without dropping individual variant branches or requiring virtual reading text', () => {
  const large = Array.from({ length: 160 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
  for (const input of [large + ' 申し込み', '申し込み' + large, '申し込み 締め切り']) {
    const seed = prepareSqliteSeed(query(input), 'normalized', undefined, []);
    expect(seed.terms.length + seed.termGroups.flat(2).length).toBeLessThanOrEqual(64);
    if (input.startsWith('申し込み')) expect(seed.termGroups[0]).toHaveLength(3);
    expect(sqliteMatchExpression(seed.terms, seed.termGroups)).not.toBe('');
  }
  for (const text of ['読み：申し込み', '除外：申し込み', 'toukyou']) {
    const seed = prepareSqliteSeed(query(text), 'kana', undefined, [], true);
    expect(sqliteMatchExpression(seed.terms, seed.termGroups)).toBe('');
  }
});

it('reads bounded thread context headers in the requested selected folders at the search snapshot', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const store = new SqliteIndex(db);
    const primary = new SqlitePrimary(store);
    primary.initialize(
      INITIAL_META,
      ['in', 'other', 'hidden'].map((folderKey) => ({
        folderKey,
        isSelected: folderKey !== 'hidden',
        accountId: 'a',
        accountName: 'a',
        name: folderKey,
        path: folderKey,
        specialUse: [],
      })),
      [],
      [],
    );
    const rows = Array.from({ length: 120 }, (_, i) => {
      const n = i + 1;
      return stored(n, {
        overrides: {
          sentAtMs: n,
          headerMessageId: ` <id-${n}> `,
          threadKey: n === 1 ? 'subj:topic' : 'ref:id-1',
          folderKey: n === 3 ? 'hidden' : n === 4 ? 'other' : 'in',
          hasAttachments: true,
        },
      });
    });
    store.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    db.exec("UPDATE document_payloads SET payload = x'000000'"); // Metadata lookup must not decode any body.
    db.exec("UPDATE documents SET body_state='encrypted' WHERE doc_no=110");
    const request = {
      op: 'primaryRead',
      action: 'threadContext',
      folderKeys: ['in', 'hidden'],
      generation: INITIAL_META.generation,
      revision: INITIAL_META.revision,
      seeds: [{ threadKey: 'ref:id-1', ancestorIds: ['id-2', 'id-3', 'id-4'], anchorMs: 110 }],
    } as const satisfies PrimaryReadRequest;
    const headers = handlePrimaryRead(store, primary, request, false) as DocumentRecord[];
    const ids = headers.map((header) => header.docNo);
    expect(ids).toHaveLength(100);
    expect(ids).toEqual(expect.arrayContaining([1, 2, 109, 110, 111]));
    expect(ids).not.toContain(3);
    expect(ids).not.toContain(4);
    expect(ids).not.toContain(5);
    const mixed = handlePrimaryRead(
      store,
      primary,
      {
        ...request,
        seeds: [
          {
            threadKey: 'subj:topic',
            relatedKeys: ['ref:id-1'],
            ancestorIds: ['id-2'],
            fromMs: 500,
            anchorMs: 110,
          },
        ],
      },
      false,
    ) as DocumentRecord[];
    expect(mixed.map((header) => header.docNo).sort((a, b) => a - b)).toEqual(
      ids.slice().sort((a, b) => a - b),
    );
    expect(headers[0]).not.toHaveProperty('payload');
    expect(headers[0]).not.toHaveProperty('syncState');
    expect(headers.find((header) => header.docNo === 110)?.hasAttachments).toBeNull();
    expect(headers.find((header) => header.docNo === 109)?.hasAttachments).toBe(true);
    expect(handlePrimaryRead(store, primary, { ...request, folderKeys: [] }, false)).toEqual([]);
    expect(
      handlePrimaryRead(store, primary, { ...request, revision: request.revision + 1 }, false),
    ).toEqual([]);
    expect(
      handlePrimaryRead(store, primary, { ...request, generation: request.generation + 1 }, false),
    ).toBeNull();
    expect(
      handlePrimaryRead(
        store,
        primary,
        { ...request, seeds: Array(201).fill(request.seeds[0]) },
        false,
      ),
    ).toBeNull();
    expect(
      handlePrimaryRead(
        store,
        primary,
        { ...request, seeds: [{ threadKey: 'subj:topic', ancestorIds: [], fromMs: 2 }] },
        false,
      ),
    ).toEqual([]);
  } finally {
    db.close();
  }
});
