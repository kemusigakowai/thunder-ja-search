import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { afterEach, expect, it, vi } from 'vitest';
import { EMPTY_FILTERS, INITIAL_META } from '../../../src/domain/models';
import { matchDocument } from '../../../src/search/document-matcher';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { IndexDatabase, withWriteTransaction } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { attachSqlitePort, detachSqlitePort } from '../../../src/storage/sqlite/sqlite-client';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import { SqliteSearchReader } from '../../../src/storage/sqlite/sqlite-reader';
import {
  ensureReadingVersion,
  updateSqliteReadings,
} from '../../../src/storage/sqlite/sqlite-readings';
import { bodyJob, dictionary, folders, mail } from './reading-fixtures';

afterEach(() => {
  detachSqlitePort();
  vi.doUnmock('@sqlite.org/sqlite-wasm');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function workerFixture() {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  vi.stubGlobal('indexedDB', new IDBFactory());
  const idb = await new IndexDatabase().open();
  const index = new SqliteIndex(db);
  const primary = new SqlitePrimary(index);
  const postMessage = vi.fn();
  const scope = {
    postMessage,
    onmessage: undefined as ((event: Pick<MessageEvent, 'data' | 'ports'>) => void) | undefined,
  };
  const send = (type: string, ports: MessagePort[] = []) =>
    scope.onmessage?.({ data: { type }, ports });
  vi.stubGlobal('self', scope);
  vi.stubGlobal('navigator', { storage: { getDirectory: vi.fn() } });
  vi.resetModules();
  vi.doMock('@sqlite.org/sqlite-wasm', () => ({
    default: async () => ({
      installOpfsSAHPoolVfs: async () => ({
        OpfsSAHPoolDb: class {
          constructor() {
            return db;
          }
        },
      }),
    }),
  }));
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const channel = new MessageChannel();
  return {
    db,
    idb,
    index,
    primary,
    send,
    async activate() {
      await import('../../../src/workers/sqlite-worker');
      send('sqlite.activate');
      await vi.waitFor(() =>
        expect(postMessage).toHaveBeenCalledWith({ type: 'sqlite.available' }),
      );
      send('sqlite.connect', [channel.port2]);
      attachSqlitePort(channel.port1);
    },
    close() {
      for (const [i, args] of timers.mock.calls.entries())
        if (args[1] === 2200) clearTimeout(timers.mock.results[i]?.value);
      channel.port2.close();
      db.close();
      idb.close();
    },
  };
}

async function search(reader: SqliteSearchReader, text: string) {
  const parsed = parseSearchQuery(text);
  if (!parsed.ok) throw Error('invalid_fixture_query');
  const meta = await reader.readMeta();
  const ids = [];
  for await (const rows of reader.iterateRanked(
    parsed.value,
    'normalized',
    EMPTY_FILTERS,
    new Set(['inbox']),
    [],
    meta,
    () => false,
    'desc',
    true,
  )) {
    for (const row of rows)
      if (matchDocument(row, parsed.value, EMPTY_FILTERS, 'normalized', [], true))
        ids.push(row.document.docNo);
  }
  return ids;
}

it('loads the dictionary on ordinary SQLite-primary startup and invalidates previously cached searches', async () => {
  const f = await workerFixture();
  try {
    f.primary.initialize(INITIAL_META, folders, [], []);
    f.index.setMeta('gramsVersion', 1);
    const rows = [mail(1, '令和'), mail(2, '支払'), mail(3, '支払', 'むかし', 'archive')];
    f.index.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    // This unselected mail has an unreadable body. A header batch must never hydrate it.
    f.db.exec("UPDATE document_payloads SET payload=x'ff' WHERE doc_no=3");
    f.db.exec(
      "CREATE TRIGGER protect_body BEFORE UPDATE OF payload ON document_payloads BEGIN SELECT RAISE(ABORT,'body write'); END",
    );
    f.db.exec("INSERT OR REPLACE INTO grams(rowid,tokens) VALUES(1,'sentinel')");
    await withWriteTransaction(f.idb, 'meta', (tx) =>
      tx.objectStore('meta').put(true, 'sqlitePrimary'),
    );
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(Error('dictionary unavailable'))
      .mockResolvedValue(new Response(dictionary));
    await f.activate();
    expect(fetch).toHaveBeenCalledWith('../reading-dictionary.tsv');
    expect(f.index.meta('readingCursor')).toBe(0);
    expect(f.primary.readMeta().revision).toBe(0);
    const reader = new SqliteSearchReader(f.idb);
    expect(await search(reader, 'reiwa')).toEqual([]);
    expect(await search(reader, 'shiharai')).toEqual([]);
    f.send('sqlite.readingMaintenance');
    await vi.waitFor(() => expect(f.index.meta('readingCursor')).toBe(-1));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(f.primary.readMeta().revision).toBe(1);
    expect(f.index.meta('revision')).toBe(1);
    expect(await search(reader, 'reiwa')).toEqual([1]);
    expect(await search(reader, 'shiharai')).toEqual([2]);
    expect(f.index.headersByDocIds(['3'])[0]?.headerReadings?.[0]?.kana).toBe('しはらい');
    expect(f.db.selectValue("SELECT rowid FROM grams WHERE grams MATCH 'sentinel'")).toBe(1);
  } finally {
    f.close();
  }
});

it('upgrades legacy readings during the first IndexedDB import', async () => {
  const f = await workerFixture();
  try {
    const writer = new IndexMutationWriter(f.idb);
    await writer.replaceScope(folders);
    await writer.upsert(mail(1, '支払'));
    await withWriteTransaction(f.idb, 'meta', (tx) =>
      tx.objectStore('meta').put(1, 'readingVersion'),
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(dictionary));
    await f.activate();
    expect(f.index.headersByDocIds(['1'])[0]).toMatchObject({
      headerReadingVersion: 2,
      headerReadings: [{ kana: 'しはらい' }],
    });
    expect(f.index.meta('readingVersion')).toBe(2);
    expect(f.index.meta('readingCursor')).toBe(-1);
    expect(await search(new SqliteSearchReader(f.idb), 'shiharai')).toEqual([1]);
  } finally {
    f.close();
  }
});

it('commits cursor and headers together across restart, body commits, flags, removal and clear', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const index = new SqliteIndex(db);
    const primary = new SqlitePrimary(index);
    primary.initialize(
      INITIAL_META,
      folders.map((folder) => ({ ...folder, isSelected: false })),
      [],
      [],
    );
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(dictionary));
    ensureReadingVersion(index);
    expect(await updateSqliteReadings(primary)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    const old = mail(1, '令和'),
      hidden = mail(2, '支払', 'むかし', 'archive'),
      deleted = mail(3, '支払');
    index.apply([old, hidden, deleted].map((row) => ({ id: row.document.docNo, row })));
    index.setMeta('readingVersion', 1);
    ensureReadingVersion(index);
    expect(await updateSqliteReadings(primary, 1)).toBe(true);
    const reopened = new SqliteIndex(db);
    const resumed = new SqlitePrimary(reopened);
    ensureReadingVersion(reopened);
    expect(reopened.meta('readingCursor')).toBe(1);
    resumed.mutate({ type: 'scope', folders });
    const scope = resumed.readMeta().scopeRevision;
    expect(
      resumed.mutate({ type: 'bodies', rows: [{ item: old, job: bodyJob(old, scope) }], now: 100 }),
    ).toEqual(['1']);
    expect(
      resumed.mutate({
        type: 'flags',
        document: { ...hidden.document, isRead: true, version: 2 },
        version: 1,
        scope,
      }),
    ).toBe(true);
    resumed.mutate({ type: 'remove', ids: ['3'] });
    const incoming = mail(4, '令和', 'れいわ');
    resumed.mutate({
      type: 'headers',
      rows: [
        { item: { ...incoming, document: { ...incoming.document, headerReadingVersion: 2 } } },
      ],
    });
    db.exec(
      "CREATE TRIGGER fail_cursor BEFORE INSERT ON meta WHEN NEW.key='readingCursor' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    const revision = resumed.readMeta().revision;
    await expect(updateSqliteReadings(resumed)).rejects.toThrow();
    expect(reopened.meta('readingCursor')).toBe(1);
    expect(resumed.readMeta().revision).toBe(revision);
    expect(reopened.headersByDocIds(['2'])[0]?.headerReadings?.[0]?.kana).toBe('むかし');
    db.exec('DROP TRIGGER fail_cursor');
    expect(await updateSqliteReadings(resumed)).toBe(false);
    expect(reopened.headersByDocIds(['1', '2', '3', '4'])).toMatchObject([
      { docNo: 1, headerReadings: [{ kana: 'れいわ' }] },
      { docNo: 2, isRead: true, version: 2, headerReadings: [{ kana: 'しはらい' }] },
      { docNo: 4, headerReadings: [{ kana: 'れいわ' }] },
    ]);
    resumed.mutate({ type: 'clear' });
    ensureReadingVersion(reopened);
    expect(reopened.meta('readingVersion')).toBe(2);
    expect(await updateSqliteReadings(resumed)).toBe(false);
  } finally {
    db.close();
  }
});

it.each(['search.start', 'search.previewDocument'] as const)(
  'serves %s for a header without readings while SQLite maintenance is pending',
  async (type) => {
    const f = await workerFixture();
    try {
      f.primary.initialize(INITIAL_META, folders, [], []);
      f.index.setMeta('gramsVersion', 1);
      const row = mail(1, '令和');
      const document = { ...row.document };
      delete document.headerReadings;
      f.index.apply([{ id: 1, row: { ...row, document } }]);
      await withWriteTransaction(f.idb, 'meta', (tx) =>
        tx.objectStore('meta').put(true, 'sqlitePrimary'),
      );
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (path) => {
        if (path === '../reading-dictionary.tsv')
          throw Error('storage worker dictionary unavailable');
        if (path === 'reading-dictionary.tsv') return new Response(dictionary);
        throw Error('unexpected request');
      });
      await f.activate();
      vi.stubGlobal(
        'BroadcastChannel',
        class {
          constructor() {
            throw Error('unexpected maintenance request');
          }
        },
      );
      const { SearchWorkerHost } = await import('../../../src/workers/search-worker-host');
      const emit = vi.fn();
      const host = new SearchWorkerHost(new SqliteSearchReader(f.idb), emit);
      try {
        if (type === 'search.previewDocument') {
          await host.handle({
            version: 1,
            requestId: 'recipient',
            type,
            payload: {
              docId: '1',
              query: 'reiwa',
              mode: 'normalized',
              targets: ['to'],
              romaji: true,
            },
          });
          expect(emit.mock.lastCall?.[0]).toMatchObject({
            type: 'search.document',
            payload: { docId: '1', subjectHighlights: [] },
          });
          expect(fetch).toHaveBeenCalledTimes(1);
        }
        await host.handle({
          version: 1,
          requestId: 'read',
          type,
          payload: {
            text: 'reiwa',
            query: 'reiwa',
            docId: '1',
            mode: 'normalized',
            romaji: true,
            useContacts: false,
            filters: EMPTY_FILTERS,
          },
        });
        const highlights = [{ startUtf16: 0, endUtf16: 2 }];
        expect(emit.mock.lastCall?.[0]).toMatchObject(
          type === 'search.start'
            ? {
                type: 'search.page',
                payload: { total: 1, hits: [{ docId: '1', subjectHighlights: highlights }] },
              }
            : { type: 'search.document', payload: { docId: '1', subjectHighlights: highlights } },
        );
        expect(fetch.mock.calls.map(([path]) => path)).toEqual([
          '../reading-dictionary.tsv',
          'reading-dictionary.tsv',
        ]);
        expect(f.primary.readMeta().revision).toBe(0);
        expect(f.index.meta('readingCursor')).toBe(0);
        expect(f.index.headersByDocIds(['1'])[0]?.headerReadings).toBeUndefined();
      } finally {
        host.dispose();
      }
    } finally {
      f.close();
    }
  },
);

it.each([false, true])(
  'finishes a cursor after the last stale mail is deleted (current mail remaining: %s)',
  async (keepCurrent) => {
    const f = await workerFixture();
    try {
      f.primary.initialize(INITIAL_META, folders, [], []);
      f.index.setMeta('gramsVersion', 1);
      f.index.apply([{ id: 1, row: mail(1, '令和') }]);
      ensureReadingVersion(f.index);
      f.primary.mutate({ type: 'remove', ids: ['1'] });
      if (keepCurrent) {
        const current = mail(2, '支払', 'しはらい');
        const item = { ...current, document: { ...current.document, headerReadingVersion: 2 } };
        f.primary.mutate({ type: 'headers', rows: [{ item }] });
      }
      await withWriteTransaction(f.idb, 'meta', (tx) =>
        tx.objectStore('meta').put(true, 'sqlitePrimary'),
      );
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(Error('unexpected dictionary load'));
      await f.activate();
      expect(f.index.meta('readingCursor')).toBe(-1);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  },
);

it('yields after an oversized header and resumes at the next document', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const index = new SqliteIndex(db);
    const primary = new SqlitePrimary(index);
    primary.initialize(INITIAL_META, folders, [], []);
    const first = mail(1, '令和');
    const rows = [
      { ...first, document: { ...first.document, references: ['x'.repeat(550_000)] } },
      mail(2, '支払'),
    ];
    index.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    ensureReadingVersion(index);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(dictionary));
    expect(await updateSqliteReadings(primary)).toBe(true);
    expect(index.meta('readingCursor')).toBe(1);
    expect(await updateSqliteReadings(primary)).toBe(false);
    expect(index.headersByDocIds(['1', '2']).map((doc) => doc.headerReadings?.[0]?.kana)).toEqual([
      'れいわ',
      'しはらい',
    ]);
  } finally {
    db.close();
  }
});
