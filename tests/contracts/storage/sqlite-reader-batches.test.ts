import 'fake-indexeddb/auto';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { expect, it, vi } from 'vitest';
import { EMPTY_FILTERS, INITIAL_META } from '../../../src/domain/models';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { IndexDatabase } from '../../../src/storage/index-database';
import * as client from '../../../src/storage/sqlite/sqlite-client';
import { contentPayload } from '../../../src/storage/sqlite/sqlite-payload';
import { SqliteSearchReader } from '../../../src/storage/sqlite/sqlite-reader';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import { handlePrimaryRead } from '../../../src/storage/sqlite/sqlite-read-operations';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { folders, mail } from './reading-fixtures';

it('yields large expanded bodies individually and serves warm header searches in order', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const reader = new SqliteSearchReader(db);
    const ids = [3, 2, 1];
    const text = 'a'.repeat(1_100_000);
    const wire = ids.map((id) => {
      const { document, content } = mail(id, '令和');
      return {
        doc_no: id,
        header_text: JSON.stringify(document),
        payload: contentPayload({
          ...content,
          values: [{ field: 'body', valueId: 'body:0', literalText: text, normalizedText: text }],
        }),
      };
    });
    vi.spyOn(client, 'selectSqlite').mockResolvedValue({ epoch: 1, seq: 0, ids });
    const fetch = vi.spyOn(client, 'fetchSqliteRecords').mockResolvedValue(wire);
    async function collect(query: string, headerOnly: boolean) {
      const parsed = parseSearchQuery(query);
      if (!parsed.ok) throw Error('invalid_test_query');
      const pages = [];
      for await (const rows of reader.iterateRanked(
        parsed.value,
        'normalized',
        EMPTY_FILTERS,
        new Set(['inbox']),
        [],
        INITIAL_META,
        () => false,
      )) {
        pages.push(rows.map((row) => row.document.docNo));
        for (const row of rows) {
          if (headerOnly) expect(row.content.values).toEqual([]);
          else expect(row.content.values[0]?.literalText.length).toBe(text.length);
        }
      }
      return pages;
    }
    expect(await collect('本文：a', false)).toEqual([[3], [2], [1]]);
    expect(await collect('本文：a', false)).toEqual([[3], [2], [1]]);
    expect(await collect('件名：令和', true)).toEqual([ids]);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    db.close();
  }
});

it('stops SQLite presentation reads before the next payload and enforces the selected scope', async () => {
  const sqlite = await sqlite3InitModule();
  const db = new sqlite.oo1.DB(':memory:');
  try {
    const index = new SqliteIndex(db);
    const primary = new SqlitePrimary(index);
    primary.initialize(INITIAL_META, folders, [], []);
    const rows = [mail(1, '令和'), mail(2, '令和'), mail(3, '令和', 'むかし', 'archive')];
    index.apply(rows.map((row) => ({ id: row.document.docNo, row })));
    const text = 'a'.repeat(1_100_000);
    db.exec('UPDATE document_payloads SET payload=? WHERE doc_no=1', {
      bind: [
        contentPayload({
          ...mail(1, '令和').content,
          values: [{ field: 'body', valueId: 'body:0', literalText: text, normalizedText: text }],
        }),
      ],
    });
    db.exec("UPDATE document_payloads SET payload=x'ff' WHERE doc_no=2");
    const get = (ids: string[]) =>
      handlePrimaryRead(
        index,
        primary,
        {
          op: 'primaryRead',
          action: 'byIds',
          ids,
          allowPartial: true,
        },
        false,
      );
    expect(get(['1', '2'])).toMatchObject([{ document: { docNo: 1 } }]);
    expect(get(['3'])).toEqual([]);
    expect(get(['3', '1'])).toEqual([]);
  } finally {
    db.close();
  }
});

it('limits IndexedDB presentation pages by message size and preserves ordinary by-ID lookups', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const writer = new IndexMutationWriter(db);
    const reader = new IndexedDbIndexReader(db);
    for (const [i, sizeBytes] of [null, 3_000_000, 100].entries()) {
      const item = mail(i + 1, '令和');
      await writer.upsert({ ...item, document: { ...item.document, sizeBytes } });
    }
    expect((await reader.getDocuments(['1', '2', '3'], true)).map((r) => r.document.docNo)).toEqual(
      [1],
    );
    expect((await reader.getDocuments(['2', '3'], true)).map((r) => r.document.docNo)).toEqual([2]);
    expect(
      (await reader.getDocuments(['3', 'missing'], true)).map((r) => r.document.docNo),
    ).toEqual([3]);
    expect(await reader.getDocuments(['missing', '2'], true)).toEqual([]);
    expect(
      (await reader.getDocuments(['3', 'missing', '2', '1'])).map((r) => r.document.docNo),
    ).toEqual([3, 2, 1]);
  } finally {
    db.close();
  }
});
