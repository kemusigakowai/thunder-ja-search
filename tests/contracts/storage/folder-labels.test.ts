import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import {
  prepareFallbackScope,
  resumeIndexedDb,
} from '../../../src/storage/legacy-idb/idb-recovery';
import {
  IndexDatabase,
  withWriteTransaction,
  requestValue,
} from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';

it('refreshes persisted display labels without changing selection, path or scope revision', async () => {
  const db = await new IndexDatabase(`folder-label-${crypto.randomUUID()}`).open();
  try {
    const writer = new IndexMutationWriter(db);
    const reader = new IndexedDbIndexReader(db);
    const folder = {
      folderKey: 'f',
      accountId: 'a',
      accountName: 'Account',
      name: '/&ZcWITA-',
      path: '/&ZcWITA-',
      specialUse: [],
      isSelected: true,
    };
    await writer.replaceScope([folder]);
    const before = await reader.readMeta();
    await writer.refreshFolderLabels([
      { ...folder, name: '旅行', isSelected: false },
      { ...folder, folderKey: 'new' },
    ]);
    expect(await reader.readScope()).toEqual([{ ...folder, name: '旅行' }]);
    const after = await reader.readMeta();
    expect(after.scopeRevision).toBe(before.scopeRevision);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.generation).toBe(before.generation);
    await writer.refreshFolderLabels([{ ...folder, name: '旅行' }]);
    expect((await reader.readMeta()).revision).toBe(after.revision);
  } finally {
    db.close();
  }
});

it('recovers the narrower folders and storage level after a scope change is interrupted', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const reader = new IndexedDbIndexReader(db),
      writer = new IndexMutationWriter(db);
    const folder = { name: 'Inbox', accountName: 'Account', folderKey: 'keep', isSelected: true };
    const oldFolders = [
      folder,
      { ...folder, folderKey: 'remove' },
      { ...folder, folderKey: 'later', isSelected: false },
    ];
    await writer.replaceScope(oldFolders, 'files');
    await withWriteTransaction(db, 'meta', (tx) => {
      tx.objectStore('meta').put(true, 'sqlitePrimary');
    });
    await prepareFallbackScope(db, [folder, { ...folder, folderKey: 'later' }], 'headers');
    await resumeIndexedDb(db);
    expect((await reader.readScope()).filter((f) => f.isSelected).map((f) => f.folderKey)).toEqual([
      'keep',
    ]);
    expect((await reader.readMeta()).contentLevel).toBe('headers');
  } finally {
    db.close();
  }
});

it('keeps the primary volume catalogued and pauses without scheduling an import for a newer schema', async () => {
  const db = await new IndexDatabase(crypto.randomUUID()).open();
  try {
    const reader = new IndexedDbIndexReader(db);
    await withWriteTransaction(db, 'meta', (tx) => {
      tx.objectStore('meta').put(true, 'sqlitePrimary');
    });
    await resumeIndexedDb(db, 'unsupported_sqlite_version');
    expect(await reader.readMeta()).toMatchObject({
      isPaused: true,
      pauseReason: 'error',
      lastErrorCode: 'unsupported_sqlite_version',
    });
    const state = await withWriteTransaction(db, 'meta', (tx) =>
      Promise.all(
        ['sqlitePrimary', 'sqliteIncompatible', 'sqliteNeedsImport'].map((key) =>
          requestValue(tx.objectStore('meta').get(key)),
        ),
      ),
    );
    expect(state).toEqual([true, 'unsupported_sqlite_version', undefined]);
    const writer = new IndexMutationWriter(db);
    await writer.setPaused(true);
    await resumeIndexedDb(db, 'index_update_failed');
    expect((await reader.readMeta()).pauseReason).toBe('user');
  } finally {
    db.close();
  }
});
