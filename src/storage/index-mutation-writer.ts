import { clearedIndexErrors } from '../domain/index-recovery';
import { performanceRecorder } from '../diagnostics/performance-recorder';
import { callSqlite } from './sqlite/sqlite-client';
import type { PrimaryCommand } from './sqlite/sqlite-primary-command';
import { aliasChannelName } from './custom-alias-store';
import { changeCustomAlias } from './custom-alias-store';
import type { CustomAlias } from '../search/custom-alias';
import { backfillHeaderReadings } from './legacy-idb/reading-backfill';
import { clearReadingIndex } from './header-reading-index';
import { NORMALIZATION_VERSION } from '../search/text-normalizer';
import { INITIAL_META } from '../domain/models';
import type {
  ContactRecord,
  ContentLevel,
  DocumentRecord,
  FolderChoice,
  FolderRecord,
  IndexJob,
  IndexMeta,
  IndexStrategy,
  StoredDocument,
} from '../domain/models';
import { withWriteTransaction, readIndexMeta, requestValue } from './index-database';
import { decodeContact } from './record-decoders';
import { migrateV2Data } from './legacy-idb/v2-maintenance';
import type { HeaderWrite, BodyWrite } from './legacy-idb/document-writer';
export type { HeaderWrite, BodyWrite } from './legacy-idb/document-writer';
import * as documents from './legacy-idb/document-writer';
import * as jobs from './job-store';
import * as scope from './scope-writer';
import * as postings from './legacy-idb/postings-rebuilder';

/** IndexedDBの書込みはこのクラスに集約する。API呼出しはtransactionの外で行う。 */
export class IndexMutationWriter {
  private sqliteEnabled = false;
  get usesSqlite() {
    return this.sqliteEnabled;
  }
  preferSqlite() {
    this.sqliteEnabled = true;
  }
  private async direct<T>(command: PrimaryCommand): Promise<T> {
    const value = await callSqlite<T>({ op: 'primaryWrite', command });
    if (value == null) throw Error('storage_sqlite_unavailable');
    return value;
  }
  private async writeDirectBatch(
    rows: readonly HeaderWrite[] | readonly BodyWrite[],
    kind: 'headers' | 'bodies',
    scopeRevision?: number,
    signal?: AbortSignal,
    now = Date.now(),
    currentIds?: () => Promise<ReadonlySet<string>>,
  ): Promise<ReadonlySet<string>> {
    if (!rows.length || signal?.aborted) return new Set();
    const allowed = currentIds ? await currentIds() : undefined;
    if (signal?.aborted) return new Set();
    const valid = allowed ? rows.filter(({ item }) => allowed.has(item.document.docId)) : rows;
    if (!valid.length) return new Set();
    const saved = await performanceRecorder.measure(
      'storage.commit',
      () =>
        kind === 'headers'
          ? this.direct<string[]>({
              type: 'headers',
              rows: valid,
              ...(scopeRevision !== undefined ? { scope: scopeRevision } : {}),
            })
          : this.direct<string[]>({
              type: 'bodies',
              rows: (valid as readonly BodyWrite[]).map(({ item, job }) => ({ item, job })),
              now,
            }),
      valid.length,
    );
    return new Set(saved);
  }
  useIndexedDb() {
    this.sqliteEnabled = false;
  }

  constructor(private readonly db: IDBDatabase) {}

  finishV2Migration(headersOnly = false): Promise<void> {
    if (this.sqliteEnabled) return Promise.resolve();
    return migrateV2Data(this.db, headersOnly);
  }

  async upsert(
    item: StoredDocument,
    expectedVersion?: number,
    expectedScopeRevision?: number,
  ): Promise<boolean> {
    const saved = await this.upsertHeadersBatch([{ item, expectedVersion }], expectedScopeRevision);
    return saved.has(item.document.docId);
  }

  async commitBodyJob(item: StoredDocument, job: IndexJob, now = Date.now()): Promise<boolean> {
    const saved = await this.commitBodyJobs([{ item, job }], undefined, now);
    return saved.has(item.document.docId);
  }

  upsertFlags(
    document: DocumentRecord,
    expectedVersion: number,
    expectedScopeRevision: number,
  ): Promise<boolean> {
    if (this.sqliteEnabled)
      return this.direct({
        type: 'flags',
        document,
        version: expectedVersion,
        scope: expectedScopeRevision,
      });
    return documents.upsertFlags(this.db, document, expectedVersion, expectedScopeRevision);
  }

  upsertHeadersBatch(
    rows: readonly HeaderWrite[],
    expectedScopeRevision?: number,
    signal?: AbortSignal,
    deferEmptyIndex = false,
  ): Promise<ReadonlySet<string>> {
    if (this.sqliteEnabled)
      return this.writeDirectBatch(rows, 'headers', expectedScopeRevision, signal);
    return documents.upsertHeadersBatch(
      this.db,
      rows,
      expectedScopeRevision,
      signal,
      deferEmptyIndex,
    );
  }

  commitBodyJobs(
    rows: readonly BodyWrite[],
    signal?: AbortSignal,
    now?: number,
    currentIds?: () => Promise<ReadonlySet<string>>,
  ): Promise<ReadonlySet<string>> {
    if (this.sqliteEnabled)
      return this.writeDirectBatch(rows, 'bodies', undefined, signal, now, currentIds);
    return documents.commitBodyJobs(this.db, rows, signal, now, currentIds);
  }

  backfillHeaderReadings(batchSize?: number): Promise<void> {
    if (this.sqliteEnabled) return Promise.resolve();
    return backfillHeaderReadings(this.db, batchSize);
  }

  backfillFileCoverage(): Promise<void> {
    if (this.sqliteEnabled) return Promise.resolve();
    return documents.backfillFileCoverage(this.db);
  }

  backfillSyncState(docId: string): Promise<DocumentRecord | undefined> {
    if (this.sqliteEnabled)
      return callSqlite<StoredDocument[]>({
        op: 'primaryRead',
        action: 'byIds',
        ids: [docId],
      }).then((rows) => rows?.[0]?.document);
    return documents.backfillSyncState(this.db, docId);
  }

  remove(docIds: readonly string[], expectedScopeRevision?: number): Promise<void> {
    if (this.sqliteEnabled)
      return this.direct({
        type: 'remove',
        ids: docIds,
        ...(expectedScopeRevision !== undefined ? { scope: expectedScopeRevision } : {}),
      });
    return documents.remove(this.db, docIds, expectedScopeRevision);
  }

  claimBodyJob(job: IndexJob, leaseMs = 120_000, now = Date.now()): Promise<IndexJob | undefined> {
    if (this.sqliteEnabled)
      return this.direct<IndexJob | false>({ type: 'claim', job, lease: leaseMs, now }).then(
        (claim) => claim || undefined,
      );
    return jobs.claimBodyJob(this.db, job, leaseMs, now);
  }

  releaseBodyClaim(job: IndexJob, now = Date.now()): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'release', job, now });
    return jobs.releaseBodyClaim(this.db, job, now);
  }

  renewBodyClaim(job: IndexJob, leaseMs = 120_000, now = Date.now()): Promise<boolean> {
    if (this.sqliteEnabled) return this.direct({ type: 'renew', job, now, lease: leaseMs });
    return jobs.renewBodyClaim(this.db, job, leaseMs, now);
  }

  resetBodyRetries(now = Date.now()): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'resetRetries', now });
    return jobs.resetBodyRetries(this.db, now);
  }

  putJob(job: IndexJob): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'putJob', job });
    return jobs.putJob(this.db, job);
  }

  deleteJob(jobId: string): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'deleteJob', id: jobId });
    return jobs.deleteJob(this.db, jobId);
  }

  refreshFolderLabels(folders: readonly FolderRecord[]): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'labels', folders });
    return scope.refreshFolderLabels(this.db, folders);
  }

  replaceScope(folders: readonly FolderChoice[], level?: ContentLevel): Promise<number> {
    if (this.sqliteEnabled)
      return this.direct({ type: 'scope', folders, ...(level ? { level } : {}) });
    return scope.replaceScope(this.db, folders, level);
  }

  setIndexStrategy(indexStrategy: IndexStrategy): Promise<void> {
    return this.sqliteEnabled
      ? Promise.resolve()
      : postings.setIndexStrategy(this.db, indexStrategy);
  }

  async beginPostingsRebuild(): Promise<void> {
    if (this.sqliteEnabled) {
      await this.direct({ type: 'rebuild' });
      return;
    }
    return postings.beginPostingsRebuild(this.db);
  }

  rebuildPostings(signal?: AbortSignal): Promise<void> {
    return this.sqliteEnabled ? Promise.resolve() : postings.rebuildPostings(this.db, signal);
  }

  async updateMeta(
    patch: Partial<
      Pick<
        IndexMeta,
        | 'isPaused'
        | 'isRunning'
        | 'discoveredCount'
        | 'lastCheckedAtMs'
        | 'pauseReason'
        | 'consecutiveErrors'
        | 'nextRetryAtMs'
        | 'failedFolders'
        | 'lastErrorCode'
        | 'indexPhase'
      >
    >,
  ): Promise<void> {
    if (this.sqliteEnabled) return this.direct({ type: 'meta', patch });
    return withWriteTransaction(this.db, 'meta', async (tx) => {
      const meta = await readIndexMeta(tx);
      tx.objectStore('meta').put({ ...meta, ...patch }, 'index');
    });
  }

  async setRevalidationCursor(folderKey: string): Promise<void> {
    if (this.sqliteEnabled)
      return this.direct({ type: 'meta', patch: { revalidationFolderCursor: folderKey } });
    return withWriteTransaction(this.db, 'meta', async (tx) => {
      const meta = await readIndexMeta(tx);
      tx.objectStore('meta').put({ ...meta, revalidationFolderCursor: folderKey }, 'index');
    });
  }

  setPaused(isPaused: boolean): Promise<void> {
    return this.updateMeta({
      ...clearedIndexErrors,
      isPaused,
      pauseReason: isPaused ? 'user' : null,
    });
  }

  changeAlias(alias: CustomAlias, remove: boolean) {
    if (this.sqliteEnabled)
      return this.direct<boolean>({ type: 'alias', alias, remove }).then(() => {
        const channel = new BroadcastChannel(aliasChannelName);
        channel.postMessage('changed');
        channel.close();
      });
    return changeCustomAlias(this.db, alias, remove);
  }

  async clear(): Promise<void> {
    if (this.sqliteEnabled) {
      await this.direct({ type: 'clear' });
      await withWriteTransaction(this.db, 'meta', async (tx) => {
        tx.objectStore('meta').delete('sqliteClearPending');
      });
      return;
    }
    await withWriteTransaction(
      this.db,
      ['documents', 'documentContents', 'jobs', 'meta', 'postings', 'folderCounts'],
      async (tx) => {
        const metaStore = tx.objectStore('meta');
        const [meta, needsImport, incompatible, alreadyPending] = await Promise.all([
          readIndexMeta(tx),
          requestValue(metaStore.get('sqliteNeedsImport')),
          requestValue(metaStore.get('sqliteIncompatible')),
          requestValue(metaStore.get('sqliteClearPending')),
        ]);
        if (tx.objectStoreNames.contains('sqliteDirty')) tx.objectStore('sqliteDirty').clear();
        clearReadingIndex(tx);
        for (const name of ['documents', 'documentContents', 'jobs', 'postings', 'folderCounts'])
          tx.objectStore(name).clear();
        if (needsImport || incompatible || alreadyPending) {
          metaStore.put(true, 'sqliteClearPending');
        }
        metaStore.put(
          {
            ...INITIAL_META,
            contactsRevision: meta.contactsRevision ?? 0,
            aliasesRevision: meta.aliasesRevision ?? 0,
            ...(meta.contentLevel ? { contentLevel: meta.contentLevel } : {}),
            indexStrategy: meta.indexStrategy,
            postingsNormalizationVersion: NORMALIZATION_VERSION,
            postingsComplete: meta.indexStrategy === 'ngram',
            isPaused: meta.isPaused,
            generation: meta.generation + 1,
            revision: meta.revision + 1,
            scopeRevision: meta.scopeRevision + 1,
          },
          'index',
        );
      },
    );
  }

  async replaceContacts(contacts: readonly ContactRecord[]): Promise<void> {
    if (this.sqliteEnabled) {
      await withWriteTransaction(this.db, 'contacts', (tx) => {
        tx.objectStore('contacts').clear();
        for (const contact of contacts) tx.objectStore('contacts').put(decodeContact(contact));
      });
      await this.direct({ type: 'contactsChanged' });
      return;
    }
    return withWriteTransaction(this.db, ['contacts', 'meta'], async (tx) => {
      const meta = await readIndexMeta(tx);
      tx.objectStore('contacts').clear();
      for (const contact of contacts) tx.objectStore('contacts').put(decodeContact(contact));
      tx.objectStore('meta').put(
        {
          ...meta,
          revision: meta.revision + 1,
          contactsRevision: (meta.contactsRevision ?? 0) + 1,
        },
        'index',
      );
    });
  }
}
