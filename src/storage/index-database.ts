import { READING_DICTIONARY_VERSION } from '../search/readings';
import { INITIAL_META, type IndexMeta } from '../domain/models';
import { decodeMeta } from './record-decoders';

export const DATABASE_NAME = 'thunder-ja-search';
export const DATABASE_VERSION = 3;

export function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        new Error(
          request.error?.name === 'QuotaExceededError'
            ? 'storage_quota_exceeded'
            : 'storage_request_failed',
        ),
      );
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(
        new Error(
          transaction.error?.name === 'QuotaExceededError'
            ? 'storage_quota_exceeded'
            : 'storage_transaction_aborted',
        ),
      );
    transaction.onerror = () =>
      reject(
        new Error(
          transaction.error?.name === 'QuotaExceededError'
            ? 'storage_quota_exceeded'
            : 'storage_transaction_failed',
        ),
      );
  });
  // 個々のrequestが先に失敗してもtransactionの拒否を未処理にしない。
  void done.catch(() => undefined);
  return done;
}

const dirtyDocuments = new WeakMap<IDBTransaction, Set<number>>();

export function markSqliteDocument(tx: IDBTransaction, id: number): void {
  const ids = dirtyDocuments.get(tx) ?? new Set<number>();
  ids.add(id);
  dirtyDocuments.set(tx, ids);
}

/** IDB要求だけを待つ処理をまとめ、要求成功後のコミット失敗も呼び出し側に伝える。 */
export async function withWriteTransaction<T>(
  db: IDBDatabase,
  stores: string | string[],
  operation: (transaction: IDBTransaction) => T | Promise<T>,
): Promise<T> {
  const names = typeof stores === 'string' ? [stores] : stores;
  const tracked = names.includes('documents') && db.objectStoreNames.contains('sqliteDirty');
  const transaction = db.transaction(
    tracked ? [...new Set([...names, 'meta', 'sqliteDirty'])] : names,
    'readwrite',
  );
  const done = transactionDone(transaction);
  try {
    const result = await operation(transaction);
    const ids = dirtyDocuments.get(transaction);
    if (tracked && ids?.size) {
      const meta = transaction.objectStore('meta');
      const seq = Number((await requestValue(meta.get('sqliteSequence'))) ?? 0) + 1;
      meta.put(seq, 'sqliteSequence');
      for (const id of ids) transaction.objectStore('sqliteDirty').put({ id, seq });
    }
    await done;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The request may already have aborted the transaction.
    }
    await done.catch(() => undefined);
    throw error;
  }
}

export async function readIndexMeta(tx: IDBTransaction): Promise<IndexMeta> {
  const raw: unknown = await requestValue(tx.objectStore('meta').get('index'));
  return raw === undefined ? INITIAL_META : decodeMeta(raw);
}

/** スキーマの生成は背景だけが行う。Workerは既存DBを開くだけにする。 */
export class IndexDatabase {
  constructor(private readonly name = DATABASE_NAME) {}

  open(): Promise<IDBDatabase> {
    return this.connect(false);
  }

  openReader(): Promise<IDBDatabase> {
    return this.connect(true);
  }

  private connect(readOnly: boolean): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      let rejected = false;
      const request = indexedDB.open(this.name, DATABASE_VERSION);
      request.onupgradeneeded = (event) => {
        const tx = request.transaction;
        if (!tx || readOnly) {
          tx?.abort();
          return;
        }
        const db = request.result;
        db.createObjectStore('sqliteDirty', { keyPath: 'id' });
        if (event.oldVersion >= 2) return;
        const fresh = event.oldVersion === 0;
        const documents = fresh
          ? db.createObjectStore('documents', { keyPath: 'docId' })
          : tx.objectStore('documents');
        if (fresh) {
          documents.createIndex('docNo', 'docNo', { unique: true });
          documents.createIndex('folderKey', 'folderKey');
          db.createObjectStore('documentContents', { keyPath: ['generation', 'docNo'] });
          db.createObjectStore('folderCounts', { keyPath: 'folderKey' });
          db.createObjectStore('folderStates', { keyPath: 'folderKey' });
          db.createObjectStore('jobs', { keyPath: 'jobId' }).createIndex('docId', 'docId');
          db.createObjectStore('contacts', { keyPath: 'contactId' });
          db.createObjectStore('meta').put(READING_DICTIONARY_VERSION, 'readingVersion');
        } else {
          // Renaming keeps the old records out of the new index without deleting them inside the upgrade.
          tx.objectStore('postings').name = 'legacyPostings';
          const metaStore = tx.objectStore('meta');
          metaStore.put({ phase: 'headers', cursor: null }, 'v2-maintenance');
          const readMeta = metaStore.get('index');
          readMeta.onsuccess = () => {
            if (readMeta.result === undefined) return;
            try {
              const meta = decodeMeta(readMeta.result);
              metaStore.put(
                {
                  ...meta,
                  indexStrategy: 'text',
                  postingsComplete: false,
                  postingsBuild: null,
                  postingsBuildCursor: null,
                  postingsGeneration: meta.generation,
                  indexPhase: 'idle',
                  isRunning: false,
                  revision: meta.revision + 1,
                },
                'index',
              );
            } catch {
              tx.abort();
            }
          };
        }
        // Negative timestamps sort newest first; missing dates follow all dated messages.
        documents.createIndex('sentAtMs', ['sortDate', 'docNo'], { unique: true });
        documents.createIndex('folderSentAtMs', ['folderKey', 'sortDate', 'docNo'], {
          unique: true,
        });
        db.createObjectStore('postings', { keyPath: ['generation', 'gram', 'shardNo'] });
      };
      request.onsuccess = () => {
        if (rejected) {
          request.result.close();
          return;
        }
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(new Error('storage_open_failed'));
      request.onblocked = () => {
        rejected = true;
        reject(new Error('storage_upgrade_blocked'));
      };
    });
  }
}
