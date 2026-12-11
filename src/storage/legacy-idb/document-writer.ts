import { limitStoredContent } from '../content-level';
import { markSqliteDocument } from '../index-database';
import { READING_DICTIONARY_VERSION } from '../../search/readings';
import {
  ReadingIndexChanges,
  mergeHeaderReadings,
  readingCursorKey,
} from '../header-reading-index';
import { performanceRecorder } from '../../diagnostics/performance-recorder';
import type { DocumentRecord, IndexJob, StoredDocument } from '../../domain/models';
import {
  requestValue,
  transactionDone,
  withWriteTransaction,
  readIndexMeta,
} from '../index-database';
import {
  encodeDocument,
  documentSyncState,
  encodeContent,
  decodeContent,
  decodeDocument,
  decodeJob,
} from '../record-decoders';
import {
  adjustFolderCounts,
  decodeFolderCounts,
  legacyFileCoverage,
  type FolderCounts,
} from '../folder-counts';
import { replacePostingBatch, type PostingChange } from './posting-index';
import { prepareIndexGrams } from '../../services/index-worker-client';
import { canCommitJob } from '../job-store';

export interface HeaderWrite {
  readonly item: StoredDocument;
  readonly expectedVersion?: number | undefined;
}
export interface BodyWrite {
  readonly item: StoredDocument;
  readonly job: IndexJob;
}
interface BatchOptions {
  readonly expectedScopeRevision?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly now?: number | undefined;
  readonly deferEmptyIndex?: boolean;
  readonly currentIds?: (() => Promise<ReadonlySet<string>>) | undefined;
}
interface PreviousDocument {
  readonly document?: DocumentRecord;
  readonly stored?: StoredDocument;
}

/** 既読・スターと後から取得したスレッドヘッダーを更新する。本文・posting・件数は読み書きしない。 */
export async function upsertFlags(
  db: IDBDatabase,
  document: DocumentRecord,
  expectedVersion: number,
  expectedScopeRevision: number,
): Promise<boolean> {
  decodeDocument(document);
  return withWriteTransaction(db, ['documents', 'meta'], async (tx) => {
    const raw: unknown = await requestValue(tx.objectStore('documents').get(document.docId));
    const old = raw === undefined ? undefined : decodeDocument(raw);
    const meta = await readIndexMeta(tx);
    if (
      !old ||
      old.version !== expectedVersion ||
      meta.scopeRevision !== expectedScopeRevision ||
      old.docNo !== document.docNo ||
      old.folderKey !== document.folderKey ||
      old.headerFingerprint !== document.headerFingerprint ||
      document.version !== old.version + 1
    ) {
      return false;
    }
    markSqliteDocument(tx, old.docNo);
    tx.objectStore('documents').put(
      encodeDocument({
        ...old,
        ...(document.references !== undefined &&
        document.inReplyTo !== undefined &&
        document.threadKey
          ? {
              references: document.references,
              inReplyTo: document.inReplyTo,
              threadKey: document.threadKey,
            }
          : {}),
        version: document.version,
        isRead: document.isRead,
        isFlagged: document.isFlagged,
      }),
    );
    tx.objectStore('meta').put({ ...meta, revision: meta.revision + 1 }, 'index');
    return true;
  });
}

export function upsertHeadersBatch(
  db: IDBDatabase,
  rows: readonly HeaderWrite[],
  expectedScopeRevision?: number,
  signal?: AbortSignal,
  deferEmptyIndex = false,
): Promise<ReadonlySet<string>> {
  return performanceRecorder.measure('storage.commit', () =>
    writeBatch(db, rows, { expectedScopeRevision, signal, deferEmptyIndex }),
  );
}

export function commitBodyJobs(
  db: IDBDatabase,
  rows: readonly BodyWrite[],
  signal?: AbortSignal,
  now?: number,
  currentIds?: () => Promise<ReadonlySet<string>>,
): Promise<ReadonlySet<string>> {
  for (const row of rows) decodeJob(row.job);
  return performanceRecorder.measure('storage.commit', () =>
    writeBatch(
      db,
      rows.map(({ item, job }) => ({ item, job, expectedVersion: job.expectedVersion })),
      { signal, now, currentIds },
    ),
  );
}

async function readPrevious(
  tx: IDBTransaction,
  generation: number,
  docId: string,
): Promise<PreviousDocument> {
  const raw: unknown = await requestValue(tx.objectStore('documents').get(docId));
  if (raw === undefined) return {};
  const document = decodeDocument(raw);
  const rawContent: unknown = await requestValue(
    tx.objectStore('documentContents').get([generation, document.docNo]),
  );
  const stored =
    rawContent === undefined ? undefined : { document, content: decodeContent(rawContent) };
  return stored ? { document, stored } : { document };
}

/** 外部Workerで索引を準備し、書込直前に版を照合する。Worker待ちでIDBトランザクションを保持しない。 */
async function writeBatch(
  db: IDBDatabase,
  rows: readonly (HeaderWrite & { readonly job?: IndexJob })[],
  { expectedScopeRevision, signal, now: fixedNow, deferEmptyIndex, currentIds }: BatchOptions,
): Promise<ReadonlySet<string>> {
  const saved = new Set<string>();
  if (!rows.length || signal?.aborted) return saved;
  const ids = new Set<string>();
  for (const { item } of rows) {
    decodeDocument(item.document);
    decodeContent(item.content);
    if (item.document.docNo !== item.content.docNo || ids.has(item.document.docId))
      throw new Error('invalid_document');
    ids.add(item.document.docId);
  }
  const read = db.transaction(['meta', 'documents', 'documentContents']);
  const readDone = transactionDone(read);
  const snapshot = await readIndexMeta(read);
  const previous = await Promise.all(
    rows.map(({ item }) => readPrevious(read, snapshot.generation, item.document.docId)),
  );
  await readDone;
  if (signal?.aborted) return saved;
  let beforeGrams: ReadonlyMap<number, readonly string[]> | undefined;
  let afterGrams: ReadonlyMap<number, readonly string[]> | undefined;
  if (
    snapshot.indexStrategy === 'ngram' &&
    (snapshot.postingsBuild ||
      (snapshot.postingsComplete && !(deferEmptyIndex && snapshot.nextDocNo === 1)))
  ) {
    try {
      const old = previous.flatMap((entry) => (entry.stored ? [entry.stored] : []));
      beforeGrams = await prepareIndexGrams(old, signal);
      afterGrams = await prepareIndexGrams(
        rows.map((row) => row.item),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) return saved;
      throw error;
    }
  }
  if (signal?.aborted) return saved;
  const valid = currentIds ? await currentIds() : undefined;
  if (signal?.aborted) return saved;
  try {
    return await withWriteTransaction(
      db,
      ['documents', 'documentContents', 'meta', 'postings', 'folderCounts', 'jobs', 'folderStates'],
      async (tx) => {
        const meta = await readIndexMeta(tx);
        if (
          (expectedScopeRevision !== undefined && meta.scopeRevision !== expectedScopeRevision) ||
          signal?.aborted
        ) {
          return saved;
        }
        // backfillSyncState can enrich a header without changing revision; normal updates and cleanup bump it.
        const sameSnapshot =
          snapshot.generation === meta.generation && snapshot.revision === meta.revision;
        const changes: PostingChange[] = [];
        const readingIndex = new ReadingIndexChanges();
        const folderCounts = new Map<string, FolderCounts>();
        const defer = deferEmptyIndex && meta.nextDocNo === 1 && !meta.postingsBuild;
        let nextDocNo = meta.nextDocNo;
        let firstStale = Infinity;
        let orderChanged = false;
        for (const [i, row] of rows.entries()) {
          let item = row.item;
          if (
            item.content.generation !== meta.generation ||
            (valid && !valid.has(item.document.docId))
          )
            continue;
          const prior =
            sameSnapshot && (!previous[i]?.document || previous[i]?.document?.headerReadings)
              ? previous[i]
              : await readPrevious(tx, meta.generation, item.document.docId);
          const old = prior?.document;
          const oldStored = prior?.stored;
          if (old?.version !== row.expectedVersion) continue;
          const job = row.job;
          const now = fixedNow ?? Date.now();
          if (job && !(await canCommitJob(tx, job, item, meta, now))) continue;
          if (old && (old.docNo !== item.document.docNo || item.document.version < old.version))
            throw new Error('invalid_document');
          const fetchedState = item.content.bodyState;
          const keepPrevious =
            oldStored?.content.bodyState.kind === 'ready' &&
            oldStored.document.headerFingerprint === item.document.headerFingerprint &&
            (fetchedState.kind === 'failed' || fetchedState.kind === 'unavailable');
          if (keepPrevious)
            item = {
              document: { ...item.document, hasAttachments: oldStored.document.hasAttachments },
              content: { ...oldStored.content, verificationState: fetchedState },
            };
          const limited = limitStoredContent(item, meta.contentLevel);
          const contentChanged = limited !== item;
          item = limited;
          const header = mergeHeaderReadings(item.document, old);
          readingIndex.replace(header.docNo, old?.headerReadings, header.headerReadings);
          if (header.headerReadingVersion !== READING_DICTIONARY_VERSION)
            firstStale = Math.min(firstStale, header.docNo);
          item = {
            document: {
              ...header,
              syncState: documentSyncState(item.content),
            },
            content: item.content,
          };
          const oldPrepared =
            sameSnapshot && oldStored ? beforeGrams?.get(oldStored.document.docNo) : undefined;
          const nextPrepared = contentChanged
            ? undefined
            : keepPrevious
              ? oldPrepared
              : afterGrams?.get(item.document.docNo);
          changes.push({
            old: oldStored,
            next: item,
            ...(oldPrepared ? { oldGrams: oldPrepared } : {}),
            ...(nextPrepared ? { nextGrams: nextPrepared } : {}),
          });
          await adjustFolderCounts(tx, oldStored, item, folderCounts);
          markSqliteDocument(tx, item.document.docNo);
          tx.objectStore('documents').put(encodeDocument(item.document));
          tx.objectStore('documentContents').put(encodeContent(item.content));
          nextDocNo = Math.max(nextDocNo, item.document.docNo + 1);
          orderChanged ||= !old || old.sentAtMs !== item.document.sentAtMs;
          if (job) {
            if (fetchedState.kind === 'failed' || fetchedState.kind === 'unavailable') {
              const retryJob = { ...job };
              delete retryJob.ephemeral;
              tx.objectStore('jobs').put({
                ...retryJob,
                state:
                  fetchedState.kind === 'failed' && job.attempts >= 5 ? 'failed' : 'retry_wait',
                claimToken: null,
                leaseExpiresAtMs: null,
                nextRunAtMs:
                  now +
                  Math.min(3_600_000, 300_000 * 2 ** Math.min(10, Math.max(0, job.attempts - 1))),
              });
            } else if (!job.ephemeral) tx.objectStore('jobs').delete(job.jobId);
          }
          saved.add(item.document.docId);
        }
        if (Number.isFinite(firstStale)) {
          const store = tx.objectStore('meta');
          const cursor = await requestValue<number | undefined>(store.get(readingCursorKey));
          if (cursor === undefined || cursor >= firstStale)
            store.put(firstStale - 1, readingCursorKey);
        }
        // 未完成の初期索引は全文検索中。構築が始まるまで転置索引への個別書込をしない。
        await readingIndex.commit(tx);
        for (const counts of folderCounts.values()) tx.objectStore('folderCounts').put(counts);
        if (meta.indexStrategy === 'ngram' && meta.postingsComplete && !defer)
          await replacePostingBatch(
            tx,
            changes,
            meta.postingsGeneration ?? meta.generation,
            false,
            signal,
          );
        if (meta.postingsBuild)
          await replacePostingBatch(tx, changes, meta.postingsBuild.generation, true, signal);
        if (saved.size)
          tx.objectStore('meta').put(
            {
              ...meta,
              ...(defer ? { postingsComplete: false } : {}),
              nextDocNo,
              revision: meta.revision + 1,
              orderRevision: (meta.orderRevision ?? 0) + Number(orderChanged),
            },
            'index',
          );
        if (signal?.aborted) throw new Error('indexing_cancelled');
        return saved;
      },
    );
  } catch (error) {
    if (signal?.aborted) return new Set();
    throw error;
  }
}

export async function backfillFileCoverage(db: IDBDatabase): Promise<void> {
  return withWriteTransaction(db, ['folderCounts', 'documents'], async (tx) => {
    const store = tx.objectStore('folderCounts');
    const rows: unknown[] = await requestValue(store.getAll());
    const legacy = rows.map(decodeFolderCounts).filter((row) => row.fileCoverage === undefined);
    const counts = await legacyFileCoverage(
      tx.objectStore('documents'),
      legacy.map((row) => row.folderKey),
    );
    for (const row of legacy) store.put({ ...row, fileCoverage: counts.get(row.folderKey) });
  });
}

/** 旧文書へ同期要約を補完する。検索値・文書版を変更しない。 */
export async function backfillSyncState(
  db: IDBDatabase,
  docId: string,
): Promise<DocumentRecord | undefined> {
  return withWriteTransaction(
    db,
    ['documents', 'documentContents', 'folderCounts', 'meta'],
    async (tx) => {
      const raw: unknown = await requestValue(tx.objectStore('documents').get(docId));
      if (raw === undefined) {
        return undefined;
      }
      const document = decodeDocument(raw);
      const meta = await readIndexMeta(tx);
      if (document.syncState?.generation === meta.generation) {
        return document;
      }
      const rawContent: unknown = await requestValue(
        tx.objectStore('documentContents').get([meta.generation, document.docNo]),
      );
      if (rawContent === undefined) {
        return document;
      }
      const content = decodeContent(rawContent);
      if (content.generation !== meta.generation || content.docNo !== document.docNo)
        throw new Error('storage_record_invalid');
      const updated = { ...document, syncState: documentSyncState(content) };
      await adjustFolderCounts(tx, { document, content }, { document: updated, content });
      markSqliteDocument(tx, updated.docNo);
      tx.objectStore('documents').put(encodeDocument(updated));
      return updated;
    },
  );
}

export async function remove(
  db: IDBDatabase,
  docIds: readonly string[],
  expectedScopeRevision?: number,
): Promise<void> {
  if (docIds.length === 0) return;
  const read = db.transaction(['meta', 'documents', 'documentContents']);
  const readDone = transactionDone(read);
  const snapshot = await readIndexMeta(read);
  const uniqueIds = [...new Set(docIds)];
  const previous = await Promise.all(
    uniqueIds.map((id) => readPrevious(read, snapshot.generation, id)),
  );
  await readDone;
  if (expectedScopeRevision !== undefined && expectedScopeRevision !== snapshot.scopeRevision)
    return;
  const grams =
    (snapshot.postingsComplete || snapshot.postingsBuild) && snapshot.indexStrategy === 'ngram'
      ? await prepareIndexGrams(previous.flatMap((p) => (p.stored ? [p.stored] : [])))
      : undefined;
  return withWriteTransaction(
    db,
    ['documents', 'documentContents', 'jobs', 'meta', 'postings', 'folderCounts'],
    async (tx) => {
      const meta = await readIndexMeta(tx);
      if (expectedScopeRevision !== undefined && expectedScopeRevision !== meta.scopeRevision) {
        return;
      }
      const snapshotCurrent =
        meta.revision === snapshot.revision && meta.generation === snapshot.generation;
      const changes: PostingChange[] = [];
      const readingIndex = new ReadingIndexChanges();
      const folderCounts = new Map<string, FolderCounts>();
      for (const [i, docId] of uniqueIds.entries()) {
        const prior =
          snapshotCurrent && (!previous[i]?.document || previous[i]?.document?.headerReadings)
            ? previous[i]
            : await readPrevious(tx, meta.generation, docId);
        const old = prior?.document;
        if (old) {
          if (prior?.stored) {
            const prepared = snapshotCurrent ? grams?.get(old.docNo) : undefined;
            changes.push({
              old: prior.stored,
              next: undefined,
              ...(prepared ? { oldGrams: prepared } : {}),
            });
            await adjustFolderCounts(tx, prior.stored, undefined, folderCounts);
          }
          markSqliteDocument(tx, old.docNo);
          readingIndex.replace(old.docNo, old.headerReadings, undefined);
          tx.objectStore('documentContents').delete([meta.generation, old.docNo]);
        }
        tx.objectStore('documents').delete(docId);
        const jobs: unknown[] = await requestValue(
          tx.objectStore('jobs').index('docId').getAllKeys(docId),
        );
        for (const jobKey of jobs) tx.objectStore('jobs').delete(jobKey as IDBValidKey);
      }
      await readingIndex.commit(tx);
      for (const counts of folderCounts.values()) tx.objectStore('folderCounts').put(counts);
      if (meta.indexStrategy === 'ngram' && meta.postingsComplete)
        await replacePostingBatch(tx, changes, meta.postingsGeneration ?? meta.generation);
      if (meta.postingsBuild) await replacePostingBatch(tx, changes, meta.postingsBuild.generation);
      tx.objectStore('meta').put(
        { ...meta, orderRevision: (meta.orderRevision ?? 0) + 1, revision: meta.revision + 1 },
        'index',
      );
    },
  );
}
