import 'fake-indexeddb/auto';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { SearchWorkerHost } from '../../../src/workers/search-worker-host';
import { prepareHeaderReadings } from '../../../src/services/header-reading-maintenance';
import { expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  type SearchPage,
  type StoredDocument,
  type HeaderReading,
} from '../../../src/domain/models';
import { hasLegacyReadings, readingCandidates } from '../../../src/storage/header-reading-index';

function item(
  docNo: number,
  subject: string,
  headerReadings?: readonly HeaderReading[],
): StoredDocument {
  return {
    document: {
      docId: String(docNo),
      docNo,
      version: 1,
      folderKey: 'a',
      subject,
      ...(headerReadings ? { headerReadings } : {}),
      sentAtMs: docNo,
      headerMessageId: null,
      headerFingerprint: 'fingerprint' + docNo,
      fromValues: [],
      toValues: [],
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      sizeBytes: 1,
    },
    content: {
      docNo,
      generation: 1,
      normalizationVersion: 3,
      extractionVersion: 1,
      bodyFingerprint: null,
      bodyState: { kind: 'pending' },
      values: [],
    },
  };
}

async function fixture() {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  const writer = new IndexMutationWriter(db);
  const reader = new IndexedDbIndexReader(db);
  await writer.replaceScope([{ folderKey: 'a', accountName: 'A', name: 'A', isSelected: true }]);
  await writer.setIndexStrategy('ngram');
  await writer.rebuildPostings();
  let result: SearchPage | undefined;
  const host = new SearchWorkerHost(
    reader,
    (reply) => {
      if (reply.type === 'search.page') result = reply.payload as SearchPage;
    },
    Date.now,
    () => 'cursor',
    async () => {},
  );
  return {
    db,
    reader,
    writer,
    async search(text: string) {
      result = undefined;
      await host.handle({
        version: 1,
        type: 'search.start',
        requestId: 'lookup',
        payload: {
          text,
          romaji: true,
          mode: 'normalized',
          filters: EMPTY_FILTERS,
          useContacts: false,
        },
      });
      return result as SearchPage | undefined;
    },
    close() {
      host.dispose();
      db.close();
    },
  };
}

it('uses stored kana for filtering and dictionary-word highlights without fetching the dictionary', async () => {
  const index = await fixture();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected_dictionary_load'));
  try {
    const old = item(1, '見積・ﾐﾂﾓﾘ', [
      { original: '見積・ﾐﾂﾓﾘ', kana: 'みつもり・みつもり', spans: [[0, 4, 0, 2]] },
    ]);
    await index.writer.upsert(old);
    expect(await index.search('mitum')).toMatchObject({
      total: 1,
      hits: [
        {
          docId: '1',
          subjectHighlights: [
            { startUtf16: 0, endUtf16: 2 },
            { startUtf16: 3, endUtf16: 6 },
          ],
        },
      ],
    });
    expect(await index.search('読み：みつ')).toMatchObject({ total: 1 });
    expect(fetch).not.toHaveBeenCalled();
    // A body job collected the document before its reading cache was available.
    const early = { ...old.document };
    delete early.headerReadings;
    expect(await index.writer.upsert({ ...old, document: { ...early, version: 2 } }, 1)).toBe(true);
    expect(await readingCandidates(index.db, /みつ/)).toEqual([1]);
    const updated = item(1, '案内', [
      { original: '案内', kana: 'あんない', spans: [[0, 4, 0, 2]] },
    ]);
    await index.writer.upsert({ ...updated, document: { ...updated.document, version: 3 } }, 2);
    expect(await readingCandidates(index.db, /みつ/)).toEqual([]);
    expect(await readingCandidates(index.db, /あんな/)).toEqual([1]);
    await index.writer.remove(['1']);
    expect(await hasLegacyReadings(index.db)).toBe(false);
    expect(await readingCandidates(index.db, /あんな/)).toEqual([]);
    await index.writer.upsert(updated);
    await index.writer.clear();
    expect(await hasLegacyReadings(index.db)).toBe(false);
    expect(await readingCandidates(index.db, /あんな/)).toEqual([]);
  } finally {
    fetch.mockRestore();
    index.close();
  }
});

it('resumes interrupted batches, recognizes compatibility symbols and preserves old reading-field semantics', async () => {
  const index = await fixture();
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('interrupted'))
    .mockImplementation(async () => new Response('株式会社\tカブシキガイシャ\n平成\tヘイセイ\n'));
  try {
    await index.writer.upsert(item(1, 'みつもり'));
    await index.writer.upsert(item(2, '㍿'));
    await expect(index.writer.backfillHeaderReadings(1)).rejects.toThrow();
    expect((await index.reader.getDocument('1'))?.document.headerReadings).toBeDefined();
    expect((await index.reader.getDocument('2'))?.document.headerReadings).toBeUndefined();
    expect(await hasLegacyReadings(index.db)).toBe(true);
    // The cache is complete when the query starts. A legacy header appears before its first batch.
    await index.writer.remove(['2']);
    expect(await hasLegacyReadings(index.db)).toBe(false);
    const ranked = index.reader.iterateRanked.bind(index.reader);
    vi.spyOn(index.reader, 'iterateRanked').mockImplementationOnce(async function* (...args) {
      await index.writer.upsert(item(3, '平成'));
      yield* ranked(...args);
    });
    expect(await index.search('読み：へい')).toMatchObject({ total: 1, hits: [{ docId: '3' }] });
    expect((await index.reader.getDocument('3'))?.document.headerReadings).toBeUndefined();
    await index.writer.upsert(item(2, '㍿'));
    expect(await index.search('kabushiki')).toMatchObject({
      total: 1,
      hits: [{ docId: '2', subjectHighlights: [{ startUtf16: 0, endUtf16: 1 }] }],
    });
    expect(await index.search('読み：かぶ')).toMatchObject({ total: 0 });
    await index.writer.backfillHeaderReadings(1);
    expect(await hasLegacyReadings(index.db)).toBe(false);
    expect(await readingCandidates(index.db, /かぶし/)).toEqual([2]);
    const readings = await prepareHeaderReadings([item(3, '㍻').document]);
    expect(readings.get('3')?.[0]?.kana).toBe('へいせい');
    expect(await index.search('kabushiki')).toMatchObject({
      total: 1,
      hits: [{ docId: '2', subjectHighlights: [{ startUtf16: 0, endUtf16: 1 }] }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
    index.close();
  }
});

it.each(['reading-dictionary.tsv', '../reading-dictionary.tsv'])(
  'retries the packaged TSV at %s when offline worker fetch fails',
  async (path) => {
    vi.resetModules();
    const { loadReadings } = await import('../../../src/workers/reading-dictionary');
    const { calculateDocumentReadings } = await import('../../../src/search/readings');
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('NetworkError'));
    const open = vi.fn();
    let status = 404;
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        open = open;
        overrideMimeType = vi.fn();
        onload?: () => void;
        status = status;
        responseText = '令和\tれいわ\n支払\tしはらい\n';
        send() {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    try {
      const doc = item(1, '令和 支払').document;
      await expect(loadReadings(path)).rejects.toThrow('reading_dictionary_unavailable');
      expect(() => calculateDocumentReadings(doc)).toThrow();
      status = 200;
      await Promise.all([loadReadings(path), loadReadings(path)]);
      expect(open.mock.calls).toEqual([
        ['GET', path],
        ['GET', path],
      ]);
      expect(calculateDocumentReadings(doc).headerReadings[0]?.kana).toBe('れいわ しはらい');
    } finally {
      fetch.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);
