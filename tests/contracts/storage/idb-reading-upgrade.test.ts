import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import {
  IndexDatabase,
  requestValue,
  withWriteTransaction,
} from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { updateIndexedDbReadings } from '../../../src/storage/legacy-idb/reading-backfill';
import { readingCandidates, readingCursorKey } from '../../../src/storage/header-reading-index';
import { resumeIndexedDb } from '../../../src/storage/legacy-idb/idb-recovery';
import * as maintenance from '../../../src/services/header-reading-maintenance';
import { bodyJob, dictionary, folders, mail } from './reading-fixtures';

afterEach(() => vi.restoreAllMocks());
const meta = (db: IDBDatabase, key: string) =>
  requestValue(db.transaction('meta').objectStore('meta').get(key));
const legacy = (db: IDBDatabase) =>
  withWriteTransaction(db, 'meta', (tx) => {
    tx.objectStore('meta').delete('readingVersion');
    tx.objectStore('meta').delete(readingCursorKey);
  });

it('marks an empty, cleared or recovered database current before its first receipt', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  const writer = new IndexMutationWriter(db);
  const prepare = vi.spyOn(maintenance, 'prepareHeaderReadings');
  try {
    await legacy(db);
    await resumeIndexedDb(db);
    const receipt = mail(1, '令和', 'れいわ');
    await writer.upsert({ ...receipt, document: { ...receipt.document, headerReadingVersion: 2 } });
    expect(await updateIndexedDbReadings(db)).toBe(false);
    await legacy(db);
    await writer.clear();
    expect(await meta(db, 'readingVersion')).toBe(2);
    expect(await updateIndexedDbReadings(db)).toBe(false);
    await legacy(db);
    await withWriteTransaction(db, 'meta', (tx) =>
      tx.objectStore('meta').put(true, 'sqlitePrimary'),
    );
    await resumeIndexedDb(db);
    expect(await meta(db, 'readingVersion')).toBe(2);
    expect(await updateIndexedDbReadings(db)).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it('leaves incompatible indexes and their progress untouched', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    await new IndexMutationWriter(db).upsert(mail(1, '令和'));
    await legacy(db);
    await resumeIndexedDb(db, 'unknown_schema');
    expect(await updateIndexedDbReadings(db)).toBe(false);
    expect(await meta(db, 'readingVersion')).toBeUndefined();
    expect(await meta(db, readingCursorKey)).toBeUndefined();
    expect(await readingCandidates(db, /むかし/)).toEqual([1]);
  } finally {
    db.close();
  }
});

it('resumes by physical docNo, replaces old grams, and reconciles concurrent mail mutations', async () => {
  const factory = new IndexDatabase(crypto.randomUUID());
  let db = await factory.open();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(dictionary));
  try {
    let writer = new IndexMutationWriter(db);
    await writer.replaceScope(folders);
    const original = mail(1, '令和'),
      removed = mail(2, '支払'),
      hidden = mail(3, '支払', 'むかし', 'archive');
    await writer.upsertHeadersBatch([original, removed, hidden].map((item) => ({ item })));
    await legacy(db);
    expect(await updateIndexedDbReadings(db, 1)).toBe(true);
    expect(await meta(db, readingCursorKey)).toBe(0);
    // A fresh v2 result may arrive before the sweep reaches an old v1 document.
    const fresh = mail(1, '令和', 'れいわ');
    const job = bodyJob(original, 1);
    expect(
      await writer.commitBodyJobs([
        { item: { ...fresh, document: { ...fresh.document, headerReadingVersion: 2 } }, job },
      ]),
    ).toEqual(new Set(['1']));
    await updateIndexedDbReadings(db, 1);
    expect(await meta(db, readingCursorKey)).toBe(1);
    db.close();
    db = await factory.open();
    writer = new IndexMutationWriter(db);
    const reader = new IndexedDbIndexReader(db);
    // A late v1 body snapshot must preserve the committed v2 reading.
    expect(await writer.commitBodyJobs([{ item: original, job }])).toEqual(new Set(['1']));
    expect((await reader.getDocument('1'))?.document.headerReadings?.[0]?.kana).toBe('れいわ');
    const prepare = maintenance.prepareHeaderReadings;
    vi.spyOn(maintenance, 'prepareHeaderReadings').mockImplementationOnce(async (docs) => {
      const result = await prepare(docs);
      expect(
        await writer.upsertFlags({ ...hidden.document, version: 2, isFlagged: true }, 1, 1),
      ).toBe(true);
      await writer.remove(['2']);
      const incoming = mail(4, '令和', 'れいわ');
      await writer.upsert({
        ...incoming,
        document: { ...incoming.document, headerReadingVersion: 2 },
      });
      return result;
    });
    await writer.backfillHeaderReadings(2);
    expect(await reader.getDocument('2')).toBeUndefined();
    expect((await reader.getDocument('3'))?.document).toMatchObject({
      version: 2,
      isFlagged: true,
      folderKey: 'archive',
      headerReadingVersion: 2,
      headerReadings: [{ original: '支払', kana: 'しはらい' }],
    });
    expect(await meta(db, readingCursorKey)).toBeUndefined();
    expect(await meta(db, 'reading-v1-covered')).toBe(
      await requestValue(db.transaction('documents').objectStore('documents').count()),
    );
    expect(await readingCandidates(db, /むか/)).toEqual([]);
    expect(await readingCandidates(db, /れいわ/)).toEqual([1, 4]);
    expect(await readingCandidates(db, /しはらい/)).toEqual([3]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

it('starts for a wholly unselected index and discards a batch prepared before clear', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const writer = new IndexMutationWriter(db);
    await writer.replaceScope(folders.map((folder) => ({ ...folder, isSelected: false })));
    const old = mail(1, '令和', 'むかし', 'archive');
    await writer.upsert(old);
    await legacy(db);
    await resumeIndexedDb(db);
    expect(await meta(db, readingCursorKey)).toBe(0);
    vi.spyOn(maintenance, 'prepareHeaderReadings').mockImplementationOnce(async () => {
      await writer.clear();
      const fresh = mail(1, '支払', 'しはらい', 'archive');
      const inserted = await writer.upsert({
        document: { ...fresh.document, headerReadingVersion: 2 },
        content: { ...fresh.content, generation: 2 },
      });
      expect(inserted).toBe(true);
      return new Map([['1', [{ original: '令和', kana: 'れいわ', spans: [] }]]]);
    });
    await writer.backfillHeaderReadings();
    expect(await meta(db, readingCursorKey)).toBeUndefined();
    expect(await meta(db, 'reading-v1-covered')).toBe(1);
    expect(await readingCandidates(db, /れいわ/)).toEqual([]);
    expect(await readingCandidates(db, /しはらい/)).toEqual([1]);
  } finally {
    db.close();
  }
});

it('bounds prepared header data and commits every document across a split page', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const writer = new IndexMutationWriter(db);
    const first = mail(1, '令和');
    const document = {
      ...first.document,
      headerReadings: [
        ...(first.document.headerReadings ?? []),
        { original: '支払', kana: 'むかし', spans: [] },
      ],
      toValues: [{ displayName: '支払', address: null, headerText: 'x'.repeat(550_000) }],
    };
    await writer.upsert({ ...first, document });
    await writer.upsert(mail(2, '支払'));
    await legacy(db);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(dictionary));
    await updateIndexedDbReadings(db);
    expect(await updateIndexedDbReadings(db)).toBe(true);
    expect(await meta(db, readingCursorKey)).toBe(1);
    expect(await updateIndexedDbReadings(db)).toBe(false);
    expect(await meta(db, 'reading-v1-covered')).toBe(2);
    expect(await readingCandidates(db, /しはらい/)).toEqual([1, 2]);
  } finally {
    db.close();
  }
});

it('retries a renamed header when its reading was prepared from the previous subject', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const writer = new IndexMutationWriter(db);
    await writer.upsert(mail(1, '令和'));
    await legacy(db);
    await updateIndexedDbReadings(db);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(dictionary));
    const prepare = maintenance.prepareHeaderReadings;
    vi.spyOn(maintenance, 'prepareHeaderReadings').mockImplementationOnce(async (docs) => {
      const prepared = await prepare(docs);
      const renamed = mail(1, '支払');
      expect(
        await writer.upsert(
          {
            ...renamed,
            document: { ...renamed.document, version: 2 },
          },
          1,
        ),
      ).toBe(true);
      return prepared;
    });
    expect(await updateIndexedDbReadings(db)).toBe(true);
    expect(await meta(db, readingCursorKey)).toBe(0);
    expect(await readingCandidates(db, /れいわ/)).toEqual([]);
    expect(await updateIndexedDbReadings(db)).toBe(false);
    expect(await meta(db, 'reading-v1-covered')).toBe(1);
    expect(await readingCandidates(db, /むかし/)).toEqual([]);
    expect(await readingCandidates(db, /しはらい/)).toEqual([1]);
  } finally {
    db.close();
  }
});
