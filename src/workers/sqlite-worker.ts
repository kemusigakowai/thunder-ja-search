import { fatalIndexError } from '../domain/index-recovery';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { SqliteIndex } from '../storage/sqlite/sqlite-index';
import { ensureGramsVersion } from '../storage/sqlite/sqlite-grams';
import { prepareFallbackScope } from '../storage/legacy-idb/idb-recovery';
import { SqlitePrimary } from '../storage/sqlite/sqlite-primary';
import { handlePrimaryRead, handleSqliteQuery } from '../storage/sqlite/sqlite-read-operations';
import type { SqliteRequest } from '../storage/sqlite/sqlite-client';
import {
  IndexDatabase,
  readIndexMeta,
  requestValue,
  transactionDone,
  withWriteTransaction,
} from '../storage/index-database';
import {
  readSqliteState,
  readSqliteSnapshot,
  readSqliteChanges,
  acknowledgeSqliteChanges,
  type SqliteChange,
} from '../storage/sqlite/sqlite-source';
import { clearReadingIndex } from '../storage/header-reading-index';
import { decodeFolder, decodeJob, documentSyncState } from '../storage/record-decoders';
import type { CustomAlias } from '../search/custom-alias';
import {
  currentSqliteHeader,
  ensureReadingVersion,
  updateSqliteReadings,
} from '../storage/sqlite/sqlite-readings';
import type { PrimaryCommand } from '../storage/sqlite/sqlite-primary-command';

let connection: IDBDatabase | undefined;
let storage: SqliteIndex | undefined;
let primary: SqlitePrimary | undefined;
let activated: Promise<void> | undefined;
let usable = false;
let readingMaintenance: Promise<void> | undefined;

function scheduleReadings() {
  const target = primary;
  if (!usable || !target || readingMaintenance || target.index.meta('readingCursor') < 0) return;
  readingMaintenance = (async () => {
    while (await updateSqliteReadings(target)) {
      checkpoint();
      await pause();
    }
  })()
    .catch(() => {
      // Leave the cursor at the last committed batch. The background alarm retries it.
      checkpoint();
    })
    .finally(() => {
      readingMaintenance = undefined;
    });
}
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let nextCheckpoint = 0;
let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRebuild() {
  const index = storage,
    target = primary;
  if (!usable || !index || !target || rebuildTimer !== undefined || index.meta('rebuildCursor') < 0)
    return;
  rebuildTimer = setTimeout(() => {
    rebuildTimer = undefined;
    const after = index.meta('rebuildCursor');
    if (after < 0 || target.readMeta().isPaused) return;
    const ids = index.database
      .selectValues('SELECT doc_no FROM documents WHERE doc_no>? ORDER BY doc_no LIMIT 32', [after])
      .map(Number);
    index.apply(
      index.rows(ids).map((row) => ({ id: row.document.docNo, row })),
      ['rebuildCursor', ids.length === 32 ? (ids.at(-1) ?? -1) : -1],
    );
    if (ids.length === 32) {
      checkpoint();
      scheduleRebuild();
    }
  }, 0);
}

const BATCH = 500,
  byteLimit = 12 * 1024 * 1024;
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function checkpoint() {
  if (performance.now() < nextCheckpoint) return;
  nextCheckpoint = performance.now() + 10_000;
  self.postMessage({ type: 'sqlite.checkpoint' });
}

async function prepareImported(change: SqliteChange) {
  const row = change.row;
  if (!row) return change;
  const document = await currentSqliteHeader(row.document);
  if (document === row.document && document.syncState?.generation === row.content.generation)
    return change;
  return {
    ...change,
    row: {
      document: {
        ...document,
        syncState: documentSyncState(row.content),
      },
      content: row.content,
    },
  };
}

async function importBatch(db: IDBDatabase, after: number, source: 'snapshot' | 'changes') {
  const rows: SqliteChange[] = [];
  let size = 0;
  while (rows.length < BATCH && size < byteLimit) {
    const n = Math.min(BATCH - rows.length, 32);
    const group =
      source === 'snapshot'
        ? await readSqliteSnapshot(db, after, n)
        : await readSqliteChanges(db, n, after);
    for (const mark of group) {
      const item = await prepareImported(mark);
      const bytes =
        item.row?.content.values.reduce((sum, value) => sum + value.literalText.length * 2, 0) ?? 0;
      if (rows.length && size + bytes > byteLimit) return { rows, done: false };
      rows.push(item);
      size += bytes;
      after = item.id;
      if (size >= byteLimit) return { rows, done: false };
    }
    if (group.length < n) return { rows, done: true };
  }
  return { rows, done: false };
}

/** SQL's committed marker precedes removal of the old copies. A crash between the
 * commits leaves IndexedDB authoritative and the source can be imported again. */
async function finishMigration(db: IDBDatabase, target: SqlitePrimary, epoch: number, seq: number) {
  const stores = Array.from(db.objectStoreNames);
  const tx = db.transaction(stores, 'readwrite');
  const done = transactionDone(tx);
  try {
    const metaStore = tx.objectStore('meta');
    const [meta, sequence, dirty, folders, jobs, aliases, count] = await Promise.all([
      readIndexMeta(tx),
      requestValue(metaStore.get('sqliteSequence')),
      requestValue(tx.objectStore('sqliteDirty').count()),
      requestValue(tx.objectStore('folderStates').getAll()),
      requestValue(tx.objectStore('jobs').getAll()),
      requestValue<CustomAlias[] | undefined>(metaStore.get('customAliases')),
      requestValue(tx.objectStore('documents').count()),
    ]);
    if (meta.generation !== epoch || Number(sequence ?? 0) !== seq || dirty) {
      await done;
      return false;
    }
    const migrated = target.index.database.selectValue('SELECT count(*) FROM documents');
    if (migrated !== count) throw Error('storage_migration_count_mismatch');
    target.initialize(meta, folders.map(decodeFolder), jobs.map(decodeJob), aliases ?? []);
    metaStore.put(true, 'sqlitePrimary');
    metaStore.delete('sqliteNeedsImport');
    metaStore.delete('sqliteClearPending');
    clearReadingIndex(tx);
    for (const store of [
      'documents',
      'documentContents',
      'postings',
      'legacyPostings',
      'sqliteDirty',
      'folderCounts',
      'jobs',
    ])
      if (tx.objectStoreNames.contains(store)) tx.objectStore(store).clear();
    await done;
    return true;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      /* already complete */
    }
    await done.catch(() => undefined);
    throw error;
  }
}

async function activate() {
  await startup;
  if (!storage || !connection || !primary) throw Error('storage_unavailable');
  const db = connection,
    index = storage,
    target = primary,
    tx = db.transaction('meta');
  const [marker, needsImport, pendingScope, pendingClear] = await Promise.all([
    requestValue(tx.objectStore('meta').get('sqlitePrimary')),
    requestValue(tx.objectStore('meta').get('sqliteNeedsImport')),
    requestValue(tx.objectStore('meta').get('sqliteScopePending')),
    requestValue(tx.objectStore('meta').get('sqliteClearPending')),
  ]);
  if (pendingClear) {
    const state = await readSqliteState(db);
    index.reset(state.epoch);
    checkpoint();
    await withWriteTransaction(db, 'meta', async (clearTx) => {
      clearTx.objectStore('meta').delete('sqliteClearPending');
    });
  }
  if (marker && !needsImport && !pendingClear) {
    if (!target.ready) throw Error('storage_primary_missing');
    ensureGramsVersion(index);
    if (pendingScope)
      await rememberSettings({ type: 'scope', folders: target.readScope() }, target, db);
  } else {
    let state = await readSqliteState(db);
    // The old v0.16.0 mirror used different tokens and a payload column. The SQL
    // schema upgrade resets its cursor. A recovery index has an independent epoch.
    if (
      index.meta('epoch') !== state.epoch ||
      target.ready ||
      pendingClear ||
      (needsImport && index.meta('recoveryImport') !== 1)
    ) {
      index.reset(state.epoch);
      if (needsImport) index.setMeta('recoveryImport', 1);
    }
    ensureGramsVersion(index);
    index.beginBulkLoad();
    try {
      for (;;) {
        state = await readSqliteState(db);
        if (index.meta('epoch') !== state.epoch) {
          index.endBulkLoad();
          index.reset(state.epoch);
          ensureGramsVersion(index);
          index.beginBulkLoad();
        }
        const cursor = index.meta('cursor');
        if (cursor >= 0) {
          const { rows, done } = await importBatch(db, cursor, 'snapshot');
          index.apply(rows, ['cursor', done ? -1 : (rows.at(-1)?.id ?? cursor)]);
          const dirty = rows.filter((row) => row.seq > 0);
          if (dirty.length) await acknowledgeSqliteChanges(db, dirty);
        } else {
          const { rows } = await importBatch(db, 0, 'changes');
          if (!rows.length) {
            index.endBulkLoad();
            if (await finishMigration(db, target, state.epoch, state.seq)) break;
          } else {
            index.apply(rows);
            await acknowledgeSqliteChanges(db, rows);
          }
        }
        checkpoint();
        await pause();
      }
    } finally {
      index.endBulkLoad();
    }
  }
  // Also covers a snapshot import partly committed by an older extension.
  ensureReadingVersion(index);
  usable = true;
  self.postMessage({ type: 'sqlite.available' });
  schedulePending();
  scheduleRebuild();
  scheduleReadings();
}

function flushPending() {
  pendingTimer = undefined;
  if (!storage || !usable) return;
  if (storage.flushPending(BATCH) >= BATCH) pendingTimer = setTimeout(flushPending, 0);
}
function schedulePending() {
  if (!pendingTimer) pendingTimer = setTimeout(flushPending, 2200);
}

async function start() {
  if (!navigator.storage?.getDirectory) throw Error('storage_unavailable');
  const sqlite = await sqlite3InitModule();
  const pool = await sqlite.installOpfsSAHPoolVfs({
    name: 'tjs-sahpool',
    initialCapacity: 4,
    preserveOnInitFailure: true,
  });
  const handle = new pool.OpfsSAHPoolDb('/mail-search.sqlite3');
  self.postMessage({ type: 'sqlite.opened' });
  connection = await new IndexDatabase().openReader();
  storage = new SqliteIndex(handle);
  primary = new SqlitePrimary(storage);
}
const startup = start().catch((error: unknown) => {
  self.postMessage({ type: 'sqlite.unavailable', code: fatalIndexError(error) });
});

/** Keep fallback configuration even on platforms which lose OPFS access at a later start. */
async function rememberSettings(command: PrimaryCommand, target: SqlitePrimary, db: IDBDatabase) {
  if (
    command.type !== 'scope' &&
    command.type !== 'labels' &&
    command.type !== 'alias' &&
    command.type !== 'clear' &&
    !(
      command.type === 'meta' &&
      (command.patch.isPaused !== undefined ||
        command.patch.nextRetryAtMs !== undefined ||
        command.patch.failedFolders !== undefined)
    )
  )
    return;
  const tx = db.transaction(['folderStates', 'meta'], 'readwrite');
  const done = transactionDone(tx);
  tx.objectStore('meta').put(target.readMeta(), 'index');
  if (command.type === 'scope' || command.type === 'labels') {
    const scope = tx.objectStore('folderStates');
    scope.clear();
    for (const folder of target.readScope()) scope.put(folder);
  }
  if (command.type === 'scope') tx.objectStore('meta').delete('sqliteScopePending');
  if (command.type === 'alias') tx.objectStore('meta').put(target.readAliases(), 'customAliases');
  await done;
}
async function handle(request: SqliteRequest, writable: boolean) {
  if (!storage || !primary || !connection || !usable) return null;
  if (request.op === 'primaryRead') return handlePrimaryRead(storage, primary, request, writable);
  if (request.op === 'primaryWrite') {
    if (!writable) return null;
    const command = request.command;
    if (
      command.type === 'meta' &&
      command.patch.isRunning === true &&
      !storage.database.selectValue('SELECT 1 FROM documents LIMIT 1')
    )
      storage.beginBulkLoad();
    // Never disable secure deletion while replacing/deleting existing mail. The
    // SQL index switches to normal mode at the first non-insert mutation.
    if (command.type === 'scope')
      await prepareFallbackScope(connection, command.folders, command.level);
    const result = primary.mutate(command);
    if (command.type === 'clear') ensureGramsVersion(storage);
    if (command.type === 'headers' || command.type === 'bodies') {
      schedulePending();
      scheduleReadings();
    }
    if (
      command.type === 'clear' ||
      (command.type === 'meta' && command.patch.isRunning === false)
    ) {
      storage.endBulkLoad();
      schedulePending();
    }
    if (command.type === 'rebuild' || (command.type === 'meta' && command.patch.isPaused === false))
      scheduleRebuild();
    await rememberSettings(command, primary, connection);
    return result;
  }
  return handleSqliteQuery(storage, primary, request, writable);
}
interface Envelope {
  id?: string;
  request?: SqliteRequest;
}
function receive(data: Envelope, port: MessagePort, writable: boolean) {
  if (typeof data?.id !== 'string' || !data.id || data.id.length > 200 || !data.request) return;
  const id = data.id;
  port.postMessage({ ack: id });
  void handle(data.request, writable)
    .then((value) => port.postMessage({ reply: id, value }))
    .catch((error: unknown) => {
      const code = fatalIndexError(error);
      port.postMessage(code ? { reply: id, error: code } : { reply: id, value: null });
    });
}
self.onmessage = (event: MessageEvent) => {
  const writable = event.data?.type === 'sqlite.connectWriter';
  if ((writable || event.data?.type === 'sqlite.connect') && event.ports[0]) {
    const port = event.ports[0];
    port.onmessage = ({ data }: MessageEvent<Envelope>) => receive(data, port, writable);
    return;
  }
  if (event.data?.type === 'sqlite.readingMaintenance') scheduleReadings();
  if (event.data?.type === 'sqlite.activate') {
    activated ??= activate().catch((error: unknown) => {
      usable = false;
      self.postMessage({ type: 'sqlite.unavailable', code: fatalIndexError(error) });
    });
  }
};
