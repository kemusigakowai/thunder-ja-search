import {
  INITIAL_META,
  type ContentLevel,
  type FolderRecord,
  type FolderChoice,
} from '../../domain/models';
import { readIndexMeta, requestValue, withWriteTransaction } from '../index-database';
import { clearReadingIndex, ensureIndexedDbReadingVersion } from '../header-reading-index';

// The OPFS and IDB commits cannot be atomic. Until SQLite confirms the change,
// recovery may use only the intersection of the previous and requested scopes.
export async function prepareFallbackScope(
  db: IDBDatabase,
  folders: readonly FolderChoice[],
  level?: ContentLevel,
) {
  const selected = new Set(
    folders.filter((folder) => folder.isSelected).map((folder) => folder.folderKey),
  );
  await withWriteTransaction(db, ['folderStates', 'meta'], async (tx) => {
    const store = tx.objectStore('folderStates'),
      metaStore = tx.objectStore('meta');
    const [meta, saved] = await Promise.all([
      readIndexMeta(tx),
      requestValue<FolderRecord[]>(store.getAll()),
    ]);
    for (const folder of saved)
      if (folder.isSelected && !selected.has(folder.folderKey))
        store.put({ ...folder, isSelected: false });
    if (level === 'headers' || (level === 'body' && meta.contentLevel !== 'headers'))
      metaStore.put({ ...meta, contentLevel: level }, 'index');
    metaStore.put(true, 'sqliteScopePending');
  });
}

/** Retain the saved scope and settings if a formerly available OPFS volume cannot open. */
export async function resumeIndexedDb(db: IDBDatabase, failure?: string) {
  const names = [
    'meta',
    'documents',
    'documentContents',
    'folderCounts',
    'jobs',
    'postings',
    'sqliteDirty',
  ];
  await withWriteTransaction(db, names, async (tx) => {
    const store = tx.objectStore('meta');
    const old = await readIndexMeta(tx);
    const stopped = failure
      ? {
          isRunning: false,
          isPaused: true,
          pauseReason:
            old.isPaused && old.pauseReason !== 'error' ? ('user' as const) : ('error' as const),
          lastErrorCode: failure,
          nextRetryAtMs: null,
        }
      : {};
    if (failure === 'unknown_schema' || failure === 'unsupported_sqlite_version') {
      // Preserve all data and authority markers of a database this version cannot interpret.
      store.put(failure, 'sqliteIncompatible');
      store.put({ ...old, ...stopped, revision: old.revision + 1 }, 'index');
      return;
    }
    if (!(await requestValue(store.get('sqlitePrimary')))) {
      await ensureIndexedDbReadingVersion(tx);
      if (failure) store.put({ ...old, ...stopped, revision: old.revision + 1 }, 'index');
      return;
    }
    for (const name of names) if (name !== 'meta') tx.objectStore(name).clear();
    clearReadingIndex(tx);
    store.put(
      {
        ...INITIAL_META,
        generation: old.generation + 1,
        scopeRevision: old.scopeRevision + 1,
        revision: old.revision + 1,
        isPaused: old.isPaused,
        pauseReason: old.isPaused ? (old.pauseReason ?? 'user') : null,
        consecutiveErrors: old.consecutiveErrors ?? 0,
        lastErrorCode: old.lastErrorCode ?? null,
        failedFolders: old.failedFolders ?? [],
        nextRetryAtMs: old.nextRetryAtMs ?? null,
        ...(old.contentLevel ? { contentLevel: old.contentLevel } : {}),
        contactsRevision: old.contactsRevision ?? 0,
        aliasesRevision: old.aliasesRevision ?? 0,
        ...stopped,
      },
      'index',
    );
    store.delete('sqlitePrimary');
    store.delete('sqliteScopePending');
    store.put(true, 'sqliteNeedsImport');
  });
}
