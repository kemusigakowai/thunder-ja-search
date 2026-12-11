import 'fake-indexeddb/auto';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { expect, it, vi } from 'vitest';
import {
  EMPTY_FILTERS,
  INITIAL_META,
  type StoredDocument,
  type SearchPage,
} from '../../../src/domain/models';
import { IndexDatabase } from '../../../src/storage/index-database';
import {
  attachSqlitePort,
  detachSqlitePort,
  type SqliteRequest,
} from '../../../src/storage/sqlite/sqlite-client';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import {
  handlePrimaryRead,
  handleSqliteQuery,
} from '../../../src/storage/sqlite/sqlite-read-operations';
import { SqliteSearchReader } from '../../../src/storage/sqlite/sqlite-reader';
import { prepareSqliteSeed } from '../../../src/storage/sqlite/sqlite-grams';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { SearchWorkerHost } from '../../../src/workers/search-worker-host';
import { mail, folders } from './reading-fixtures';

function message(
  id: number,
  subject: string,
  kana: string,
  text: string,
  field: 'body' | 'file' | 'attachment' = 'body',
): StoredDocument {
  const row = mail(id, subject, kana);
  return {
    ...row,
    content: {
      ...row.content,
      values: [
        { field, valueId: field + ':0', literalText: text, normalizedText: text.toLowerCase() },
      ],
    },
  };
}

it('uses FTS to choose payloads while keeping virtual header matches, result order and visible snippets', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  const idb = await new IndexDatabase(crypto.randomUUID()).open();
  const ports = new MessageChannel();
  try {
    const index = new SqliteIndex(db);
    const primary = new SqlitePrimary(index);
    primary.initialize(
      INITIAL_META,
      folders,
      [],
      [{ kind: 'surface', target: '宛名', reading: 'えいりあす' }],
    );
    const sender = message(4, '連絡', 'れんらく', '会議 taro');
    const rows = [
      message(1, '通知', 'つうち', 'FastAPI and tanaka'),
      message(2, '発表', 'あぴ', 'short excerpt without the query'),
      message(3, '案内', 'あぴ', '広告'),
      {
        ...sender,
        document: {
          ...sender.document,
          fromValues: [
            { headerText: '田中', displayName: '田中', address: 'contact@test.invalid' },
          ],
          headerReadings: [
            ...(sender.document.headerReadings ?? []),
            { original: '田中', kana: 'たなか', spans: [] },
          ],
        },
      },
      message(5, '宛名', 'やまだ', 'taro'),
      message(6, '予定', 'よてい', 'FastAPI.txt', 'attachment'),
      message(7, '予定', 'よてい', 'FastAPI', 'file'),
      message(8, 'その他', 'そのた', 'ap ... pi'),
      message(9, '予定', 'よてい', 'えいりあす nickname'),
      message(10, '田中', 'たなか', '検索に無関係'),
    ];
    index.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    const pending = message(11, '処理中', 'しょりちゅう', 'API');
    index.apply(
      [
        {
          id: 11,
          row: { ...pending, content: { ...pending.content, bodyState: { kind: 'pending' } } },
        },
      ],
      undefined,
      true,
    );
    ports.port2.onmessage = ({ data }: { data: { id: string; request: SqliteRequest } }) => {
      const { request } = data;
      if (request.op === 'primaryWrite') throw Error('unexpected writer');
      const value =
        request.op === 'primaryRead'
          ? handlePrimaryRead(index, primary, request, false)
          : handleSqliteQuery(index, primary, request, false);
      ports.port2.postMessage({ reply: data.id, value });
    };
    attachSqlitePort(ports.port1);
    const body = vi.spyOn(index, 'wireRows');
    const headers = vi.spyOn(index, 'headerWireRows');
    const visible = vi.spyOn(index, 'rowsByDocIds');
    async function search(text: string, sortOrder: 'desc' | 'relevance' = 'desc', romaji = true) {
      body.mockClear();
      headers.mockClear();
      visible.mockClear();
      const reader = new SqliteSearchReader(idb);
      vi.spyOn(reader, 'readContacts').mockResolvedValue([
        { contactId: 'c', names: ['nickname'], addresses: ['contact@test.invalid'] },
      ]);
      const emit = vi.fn();
      const host = new SearchWorkerHost(reader, emit);
      try {
        await host.handle({
          version: 1,
          requestId: 'test',
          type: 'search.start',
          payload: {
            text,
            sortOrder,
            romaji,
            useContacts: true,
            mode: 'normalized',
            filters: EMPTY_FILTERS,
          },
        });
        const event = emit.mock.lastCall?.[0];
        expect(event?.type).toBe('search.page');
        const hits = (event.payload as SearchPage).hits;
        return {
          hits,
          ids: hits.map((hit) => Number(hit.docId)),
          body: body.mock.calls.flatMap(([ids]) => ids),
          headers: headers.mock.calls.flatMap(([ids]) => ids),
          visible: visible.mock.calls.flatMap(([ids]) => ids),
        };
      } finally {
        host.dispose();
      }
    }
    for (const order of ['desc', 'relevance'] as const) {
      const result = await search('api', order);
      expect([...result.ids].sort((a, b) => a - b)).toEqual([1, 2, 3, 6, 7, 11]);
      expect(new Set(result.body)).toEqual(new Set([1, 6, 7, 8, 11]));
      expect(result.headers).toContain(2);
      expect(result.visible).toContain('2');
      index.setMeta('rebuildCursor', 0);
      expect((await search('api', order)).hits).toEqual(result.hits);
      expect(headers).not.toHaveBeenCalled();
      index.setMeta('rebuildCursor', -1);
    }
    expect((await search('tanaka')).ids).toEqual([10, 4, 1]);
    expect((await search('tanaka 会議')).ids).toEqual([4]);
    expect((await search('yamada taro')).ids).toEqual([5]);
    const excluded = await search('api 除外：広告');
    expect(excluded.ids).toEqual([11, 7, 6, 2, 1]);
    expect(excluded.headers).toEqual([]);
    const alias = await search('えいりあす', 'desc', false);
    expect(alias.ids).toEqual([9, 5]);
    expect(alias.headers).toContain(5);
    const contact = await search('nickname', 'desc', false);
    expect(contact.ids).toEqual([9, 4]);
    expect(contact.headers).toContain(4);
  } finally {
    detachSqlitePort();
    ports.port2.close();
    idb.close();
    db.close();
    vi.restoreAllMocks();
  }
});

it('reads bodies if even one positive spelling has no reliable FTS seed', () => {
  const parsed = parseSearchQuery('api "\ud800"');
  if (!parsed.ok) throw Error('invalid_fixture_query');
  expect(
    prepareSqliteSeed(parsed.value, 'normalized', undefined, [], true).bodySpellings,
  ).toBeUndefined();
});
