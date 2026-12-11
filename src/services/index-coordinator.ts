import { READING_DICTIONARY_VERSION } from '../search/readings';
import { readThreadHeaders } from '../search/threads';
import { prepareHeaderReadings } from './header-reading-maintenance';
import { NORMALIZATION_VERSION } from '../search/text-normalizer';
import type {
  ContentLevel,
  DocumentRecord,
  DocumentSyncState,
  FolderRecord,
  FailedFolderRecord,
  IndexJob,
} from '../domain/models';
import { BODY_FETCH_CONCURRENCY, MAX_BODY_REVALIDATIONS_PER_RUN } from '../domain/limits';
import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import type { HeaderWrite, IndexMutationWriter } from '../storage/index-mutation-writer';
import { ThunderbirdGateway } from '../thunderbird/thunderbird-gateway';
import type { ApiAccount, ApiFolder, ApiHeader } from '../thunderbird/api-types';
import {
  EXTRACTION_VERSION,
  BodyIndexer,
  headerValues,
  legacyEmptyFingerprints,
} from './body-indexer';
import { BoundedBodyFetchQueue } from './bounded-body-fetch-queue';
import { performanceRecorder } from '../diagnostics/performance-recorder';
import { JobScheduler } from './job-scheduler';
import { BodyCommitBatch } from './body-commit-batch';

import { clearedIndexErrors, fatalIndexError, scheduleIndexFailure } from './index-recovery';
import { migrateIndexedFolder, removeUnselectedFolderDocuments } from './folder-scope-migration';
const REMOVE_BATCH_SIZE = 100;
const PRIORITY_LIMIT = 64;

interface BodyWork {
  readonly document: DocumentRecord;
  readonly header: ApiHeader;
  readonly job: IndexJob;
  readonly includeFiles: boolean;
  readonly isLocal: boolean;
}

/** フォルダーを最後まで読み終えた場合だけ、見つからなかった文書を削除する。 */
export class IndexCoordinator {
  private running: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private rerun = false;
  private fullScanRequested = false;
  private changeEpoch = 0;
  private readonly inFlightDocIds = new Set<string>();
  private readonly priorityHeaders = new Map<string, Set<number>>();
  private readonly pendingFolderKeys = new Set<string>();
  private readonly gateway = new ThunderbirdGateway();
  private readonly bodyIndexer = new BodyIndexer();
  private readonly scheduler: JobScheduler;
  private fastLocalFetch = true;

  constructor(
    private readonly reader: IndexedDbIndexReader,
    private readonly writer: IndexMutationWriter,
  ) {
    this.scheduler = new JobScheduler(reader, writer);
  }

  noteFolderChange(): void {
    if (this.running) this.changeEpoch++;
  }

  start(
    folderKeys?: readonly string[],
    hasMessageChanges = true,
    priority = false,
    newHeaders: readonly ApiHeader[] = [],
  ): void {
    if (hasMessageChanges) this.changeEpoch++;
    if (folderKeys === undefined) this.fullScanRequested = true;
    else for (const folderKey of folderKeys) this.pendingFolderKeys.add(folderKey);
    const key = folderKeys?.[0];
    if (priority && key !== undefined) {
      const ids = this.priorityHeaders.get(key) ?? new Set<number>();
      for (const header of newHeaders.slice(0, PRIORITY_LIMIT)) {
        if (ids.size >= PRIORITY_LIMIT) break;
        if (!header.folder || header.folder.id === key) ids.add(header.id);
      }
      this.priorityHeaders.set(key, ids);
    }
    if (this.running) {
      this.rerun = true;
      return;
    }
    const requestedFolders = this.fullScanRequested ? undefined : new Set(this.pendingFolderKeys);
    this.fullScanRequested = false;
    this.pendingFolderKeys.clear();
    this.controller = new AbortController();
    const signal = this.controller.signal;
    let retryImmediately = true;
    this.running = this.run(signal, requestedFolders, this.changeEpoch)
      .catch(async (error: unknown) => {
        retryImmediately = false;
        if (!signal.aborted) await scheduleIndexFailure(this.reader, this.writer, error);
      })
      .catch(() => {
        /* A closed database is checked again on startup. */
      })
      .finally(async () => {
        try {
          await this.writer.updateMeta({ isRunning: false });
          if (this.rerun && retryImmediately) {
            const meta = await this.reader.readMeta();
            retryImmediately = !meta.isPaused && !meta.nextRetryAtMs;
          }
        } catch {
          retryImmediately = false;
        }
        if (!retryImmediately || signal.aborted) {
          this.rerun = false;
          this.pendingFolderKeys.clear();
          this.fullScanRequested = false;
        }
        if (!this.rerun) this.priorityHeaders.clear();
        this.running = null;
        this.controller = null;
        if (this.rerun && !signal.aborted) {
          this.rerun = false;
          const full = this.fullScanRequested;
          const folders = [...this.pendingFolderKeys];
          this.fullScanRequested = false;
          this.pendingFolderKeys.clear();
          this.start(full ? undefined : folders);
        }
      });
  }

  async stop(): Promise<void> {
    this.rerun = false;
    this.fullScanRequested = false;
    this.pendingFolderKeys.clear();
    this.priorityHeaders.clear();
    this.controller?.abort();
    await this.running;
  }

  async replaceScope(folders: readonly FolderRecord[], level?: ContentLevel): Promise<void> {
    await this.stop();
    const revision = await this.writer.replaceScope(folders, level);
    const selected = new Set(
      folders.filter((folder) => folder.isSelected).map((folder) => folder.folderKey),
    );
    await this.removeUnselectedFolders(selected, revision);
    await this.writer.updateMeta({ ...clearedIndexErrors, isPaused: false, isRunning: false });
    if (selected.size) this.start();
  }

  async migrateFolder(original: ApiFolder, next?: ApiFolder): Promise<void> {
    await this.stop();
    const wasPaused = await migrateIndexedFolder(
      this.reader,
      this.writer,
      this.gateway,
      original,
      next,
    );
    if (!wasPaused) this.start();
  }

  private async removeUnselectedFolders(
    selectedKeys: ReadonlySet<string>,
    scopeRevision: number,
    affectedFolders?: ReadonlySet<string>,
    interrupted?: () => boolean,
  ): Promise<void> {
    await removeUnselectedFolderDocuments(
      this.reader,
      this.writer,
      selectedKeys,
      scopeRevision,
      affectedFolders,
      interrupted,
    );
  }

  private async run(
    signal: AbortSignal,
    affectedFolders: ReadonlySet<string> | undefined,
    scanEpoch: number,
  ): Promise<void> {
    const scanStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const queue = new BoundedBodyFetchQueue<void>(BODY_FETCH_CONCURRENCY);
    const commit = new BodyCommitBatch(this.writer, signal);
    this.fastLocalFetch = true;
    try {
      const meta = await this.reader.readMeta();
      if (meta.isPaused || (meta.nextRetryAtMs ?? 0) > Date.now() || signal.aborted) return;
      if (affectedFolders !== undefined && affectedFolders.size === 0) {
        await this.writer.updateMeta({ isRunning: true, indexPhase: 'indexing' });
        await this.writer.setIndexStrategy('ngram');
        await this.writer.rebuildPostings(signal);
        return;
      }
      // 保存済み本文の索引を、時間のかかるメールAPIの照合より先に完成させる。
      if (
        !this.writer.usesSqlite &&
        (meta.postingsBuild ||
          !meta.postingsComplete ||
          meta.indexStrategy !== 'ngram' ||
          meta.postingsNormalizationVersion !== NORMALIZATION_VERSION)
      ) {
        if (meta.postingsBuild || (await this.reader.status()).documentCount > 0) {
          await this.writer.updateMeta({ isRunning: true, indexPhase: 'indexing' });
          await this.writer.setIndexStrategy('ngram');
          await this.writer.rebuildPostings(signal);
          if (signal.aborted) return;
        }
      }
      await this.writer.updateMeta({ isRunning: true, discoveredCount: 0, indexPhase: 'fetching' });
      let discovered = 0;
      // Old profiles acquire RFC threading metadata in bounded batches alongside ordinary sync.
      let legacyHeaderBudget = 128;
      const revalidations = new Map<string, BodyWork[]>();
      let completedFolders = 0;
      let temporaryFailures = 0;
      const emptyFingerprints = await legacyEmptyFingerprints();
      const jobsByDoc = new Map((await this.reader.readJobs()).map((job) => [job.docId, job]));
      const dueJobIds = new Set(
        (await this.scheduler.due(Date.now(), [...jobsByDoc.values()])).map((job) => job.docId),
      );
      const selected = (await this.reader.readScope()).filter((folder) => folder.isSelected);
      const byKey = new Map(selected.map((folder) => [folder.folderKey, folder]));
      const scope = selected.filter(
        (folder) => !affectedFolders || affectedFolders.has(folder.folderKey),
      );
      const failures = new Map(
        (meta.failedFolders ?? [])
          .filter((failure) => byKey.has(failure.folderKey))
          .map((failure) => [failure.folderKey, failure]),
      );
      // IMAPはキャッシュ状態を確実に判定できないため、同時取得は従来の2通まで。
      const accounts = await messenger.accounts.list(false).catch(() => []);
      const localAccounts = new Set(
        accounts
          .filter((account) => ['none', 'local', 'pop3'].includes(account.type))
          .map((account) => account.id),
      );
      const selectedKeys = new Set(scope.map((folder) => folder.folderKey));
      const interrupted = () => signal.aborted || this.changeEpoch !== scanEpoch;
      await this.removeUnselectedFolders(
        selectedKeys,
        meta.scopeRevision,
        affectedFolders,
        interrupted,
      );
      let folderAccounts: Promise<readonly ApiAccount[] | null> | undefined;
      const isMissingFolder = async (folder: FolderRecord, error: unknown) => {
        if (
          error instanceof Error &&
          /folder_missing|folder.*(?:not found|not be found|does not exist)|no folder.*id/iu.test(
            error.message,
          )
        )
          return true;
        // A failed offline account lookup is not evidence that the folder was removed.
        folderAccounts ??= messenger.accounts.list(true).catch(() => null);
        const all = await folderAccounts;
        if (!all?.length) return false;
        const account = all.find((a) => a.id === folder.accountId);
        if (!account) return true;
        if (!account.rootFolder?.subFolders) return false;
        const exists = (f: ApiFolder): boolean =>
          f.id === folder.folderKey || !!f.subFolders?.some(exists);
        return !exists(account.rootFolder);
      };
      const indexChunk = async (
        folder: FolderRecord,
        headers: readonly ApiHeader[],
        existing: Map<string, DocumentRecord[]>,
        duplicateHashes: ReadonlySet<string>,
        sequence: { next: number },
        countDiscovered = true,
      ) => {
        const newHeaders: HeaderWrite[] = [];
        const immediate: BodyWork[] = [];
        for (const header of headers) {
          if (signal.aborted) return;
          const hash = await this.gateway.headerFingerprint(header);
          const matching = existing.get(hash);
          const oldRecord = matching?.shift();
          if (matching?.length === 0) existing.delete(hash);
          let record = oldRecord;
          if (record && record.syncState?.generation !== meta.generation)
            record = await this.writer.backfillSyncState(record.docId);
          const old =
            record?.syncState?.generation === meta.generation
              ? { document: record, content: record.syncState }
              : record
                ? await this.reader.getDocument(record.docId)
                : undefined;
          const docId = record?.docId ?? crypto.randomUUID();
          const docNo = record?.docNo ?? sequence.next++;
          let document = old
            ? {
                ...old.document,
                version: old.document.version + 1,
                isRead: header.read,
                isFlagged: header.flagged,
              }
            : await this.gateway.document(
                header,
                folder.folderKey,
                docId,
                docNo,
                (record?.version ?? 0) + 1,
              );
          let hasThreadUpdate = false;
          if (
            messenger.messages.getHeaders &&
            document.references === undefined &&
            (!old
              ? meta.contentLevel === 'headers' || header.headersOnly
              : legacyHeaderBudget > 0 &&
                (meta.contentLevel === 'headers' ||
                  old.content.bodyState.kind === 'ready' ||
                  header.headersOnly))
          ) {
            if (old) legacyHeaderBudget--;
            try {
              const headers = await messenger.messages.getHeaders(header.id, {
                decodeHeaders: false,
              });
              if (signal.aborted) return;
              document = {
                ...document,
                ...readThreadHeaders({ contentType: 'message/rfc822', headers }, document),
              };
              hasThreadUpdate = true;
            } catch {
              // Offline or unavailable headers still support subject/date grouping.
            }
          }
          const changed =
            !old ||
            hasThreadUpdate ||
            old.document.isRead !== document.isRead ||
            old.document.isFlagged !== document.isFlagged;
          if (old && !changed) document = old.document;
          else if (old) document = { ...document, hasAttachments: old.document.hasAttachments };
          if (signal.aborted) return;
          const content: DocumentSyncState = old?.content ?? {
            generation: meta.generation,
            normalizationVersion: NORMALIZATION_VERSION,
            extractionVersion: 1,
            bodyState: { kind: 'pending' as const },
            bodyFingerprint: null,
          };
          if (!old)
            newHeaders.push({
              item: {
                document,
                content: { ...content, docNo, values: headerValues(document) },
              },
              expectedVersion: record?.version,
            });
          else if (
            changed &&
            !(await this.writer.upsertFlags(document, old.document.version, meta.scopeRevision))
          )
            continue;
          if (countDiscovered) discovered++;
          if (meta.contentLevel === 'headers') continue;
          const checkLegacyEmpty =
            content.bodyState.kind === 'ready' &&
            !content.emptyBodyChecked &&
            content.bodyFingerprint !== null &&
            emptyFingerprints.has(content.bodyFingerprint);
          const needsBody =
            checkLegacyEmpty ||
            content.bodyState.kind === 'pending' ||
            content.bodyState.kind === 'failed' ||
            content.bodyState.kind === 'unavailable' ||
            duplicateHashes.has(hash) ||
            dueJobIds.has(docId) ||
            (content.bodyState.kind === 'ready' &&
              meta.contentLevel !== 'body' &&
              document.hasAttachments === true &&
              content.extractionVersion < EXTRACTION_VERSION) ||
            (content.bodyState.kind === 'ready' &&
              content.bodyState.indexedAtMs < Date.now() - 86400000);
          if (!needsBody) continue;
          const existingJob = jobsByDoc.get(docId);
          if (
            existingJob?.state === 'failed' ||
            (existingJob !== undefined && !dueJobIds.has(existingJob.docId)) ||
            (existingJob?.state === 'retry_wait' && existingJob.nextRunAtMs > Date.now()) ||
            (existingJob?.state === 'running' && (existingJob.leaseExpiresAtMs ?? 0) > Date.now())
          )
            continue;
          const queuedJob: IndexJob = existingJob
            ? {
                ...existingJob,
                expectedVersion: document.version,
                scopeRevision: meta.scopeRevision,
                generation: meta.generation,
                folderKey: folder.folderKey,
              }
            : {
                jobId: docId,
                docId,
                expectedVersion: document.version,
                scopeRevision: meta.scopeRevision,
                state: 'queued' as const,
                generation: meta.generation,
                folderKey: folder.folderKey,
                ...(!duplicateHashes.has(hash) && content.bodyState.kind === 'pending'
                  ? { ephemeral: true as const }
                  : {}),
                reason: duplicateHashes.has(hash)
                  ? 'duplicate'
                  : content.bodyState.kind === 'ready'
                    ? 'revalidate'
                    : 'initial',
                claimToken: null,
                attempts: 0,
                nextRunAtMs: Date.now(),
              };
          const work: BodyWork = {
            document,
            header,
            job: queuedJob,
            includeFiles: meta.contentLevel !== 'body',
            isLocal: localAccounts.has(folder.accountId),
          };
          if (
            content.bodyState.kind === 'ready' &&
            !duplicateHashes.has(hash) &&
            !checkLegacyEmpty
          ) {
            const candidates = revalidations.get(folder.folderKey) ?? [];
            candidates.push(work);
            candidates.sort((a, b) => {
              const stateA = a.document.syncState?.bodyState;
              const stateB = b.document.syncState?.bodyState;
              return (
                Number(
                  b.document.hasAttachments === true &&
                    (b.document.syncState?.extractionVersion ?? 0) < EXTRACTION_VERSION,
                ) -
                  Number(
                    a.document.hasAttachments === true &&
                      (a.document.syncState?.extractionVersion ?? 0) < EXTRACTION_VERSION,
                  ) ||
                (stateA?.kind === 'ready' ? stateA.indexedAtMs : 0) -
                  (stateB?.kind === 'ready' ? stateB.indexedAtMs : 0) ||
                a.document.docNo - b.document.docNo
              );
            });
            if (candidates.length > MAX_BODY_REVALIDATIONS_PER_RUN) candidates.pop();
            revalidations.set(folder.folderKey, candidates);
          } else immediate.push(work);
        }
        // A temporary dictionary failure leaves these headers searchable through legacy fallback.
        const readings = await prepareHeaderReadings(
          newHeaders.map((row) => row.item.document),
          signal,
        ).catch(() => undefined);
        const prepared = newHeaders.map((row) => {
          const values = readings?.get(row.item.document.docId);
          return values
            ? {
                ...row,
                item: {
                  ...row.item,
                  document: {
                    ...row.item.document,
                    headerReadings: values,
                    headerReadingVersion: READING_DICTIONARY_VERSION,
                  },
                },
              }
            : row;
        });
        const saved = await this.writer.upsertHeadersBatch(
          prepared,
          meta.scopeRevision,
          signal,
          true,
        );
        const skipped = new Set(
          newHeaders
            .filter((row) => !saved.has(row.item.document.docId))
            .map((row) => row.item.document.docId),
        );
        if (countDiscovered) discovered -= skipped.size;
        for (const work of immediate)
          if (!skipped.has(work.document.docId))
            await this.scheduleBody(work, queue, commit, signal, scanEpoch);
      };
      const takePriority = async (activeKey: string, insertedEarly: Set<number>) => {
        const first = this.priorityHeaders.entries().next().value;
        if (!first || signal.aborted) return;
        const [key, ids] = first;
        this.priorityHeaders.delete(key);
        const folder = byKey.get(key);
        if (!folder) return;
        const current = await this.reader.readMeta();
        if (current.isPaused || current.scopeRevision !== meta.scopeRevision) return;
        // Thunderbird sends the actual message IDs even if the target folder is already being listed.
        // Missing and moved messages, and unnotified overflow, are reconciled by the queued folder scan.
        if (!ids.size) {
          try {
            for await (const headers of this.gateway.headers(key, signal)) {
              for (const header of headers.slice(0, PRIORITY_LIMIT)) ids.add(header.id);
              break;
            }
          } catch {
            return;
          }
        }
        const fresh: ApiHeader[] = [];
        const hashes = new Set<string>();
        for (const id of ids) {
          if (signal.aborted) return;
          const header = await messenger.messages.get(id).catch(() => null);
          if (!header || header.folder?.id !== key) continue;
          const hash = await this.gateway.headerFingerprint(header);
          if (
            hashes.has(hash) ||
            (await this.reader.hasHeaderFingerprint(key, hash, header.date?.getTime() ?? null))
          )
            continue;
          hashes.add(hash);
          fresh.push(header);
        }
        if (!fresh.length) return;
        await indexChunk(folder, fresh, new Map(), new Set(), { next: current.nextDocNo }, false);
        if (key === activeKey) for (const header of fresh) insertedEarly.add(header.id);
        await queue.drain();
        await commit.drain();
      };
      for (const folder of scope) {
        if (signal.aborted) return;
        if (this.priorityHeaders.size) await takePriority('', new Set());
        const insertedEarly = new Set<number>();
        const existing = new Map<string, DocumentRecord[]>();
        for await (const documents of this.reader.iterateHeaders(folder.folderKey)) {
          for (const item of documents) {
            const same = existing.get(item.headerFingerprint) ?? [];
            same.push(item);
            existing.set(item.headerFingerprint, same);
          }
        }
        const duplicateHashes = new Set(
          [...existing].filter(([, records]) => records.length > 1).map(([hash]) => hash),
        );
        try {
          for await (const headers of this.gateway.headers(folder.folderKey, signal)) {
            const pageMeta = await this.reader.readMeta();
            if (pageMeta.scopeRevision !== meta.scopeRevision || signal.aborted) return;
            const sequence = { next: pageMeta.nextDocNo };
            for (let offset = 0; offset < headers.length; offset += 128) {
              const batch = headers.slice(offset, offset + 128);
              const unseen = insertedEarly.size
                ? batch.filter((h) => !insertedEarly.delete(h.id))
                : batch;
              discovered += batch.length - unseen.length;
              await indexChunk(folder, unseen, existing, duplicateHashes, sequence);
              if (this.priorityHeaders.size) {
                await takePriority(folder.folderKey, insertedEarly);
                sequence.next = (await this.reader.readMeta()).nextDocNo;
              }
            }
            await this.writer.updateMeta({ discoveredCount: discovered });
          }
          await queue.drain();
          await commit.drain();
          if (signal.aborted) return;
          // Only pre-existing records left unmatched after the complete API listing are missing.
          const missing = [...existing.values()].flat();
          for (let i = 0; i < missing.length && !interrupted(); i += REMOVE_BATCH_SIZE) {
            const docIds = missing.slice(i, i + REMOVE_BATCH_SIZE).map((item) => item.docId);
            await this.writer.remove(docIds, meta.scopeRevision);
          }
          completedFolders++;
          failures.delete(folder.folderKey);
        } catch (error) {
          if (signal.aborted) return;
          if (
            fatalIndexError(error) ||
            (error instanceof Error && /^(storage_|sqlite_)/u.test(error.message))
          )
            throw error;
          const missing = await isMissingFolder(folder, error);
          if (!missing) temporaryFailures++;
          const failure: FailedFolderRecord = {
            folderKey: folder.folderKey,
            folderName: folder.name,
            code: missing ? 'folder_missing' : 'folder_scan_failed',
            failedAtMs: Date.now(),
          };
          failures.set(folder.folderKey, failure);
        }
      }
      // 初回・再試行を先に進めた後、フォルダーを巡回して通常再確認を割り当てる。
      const keys = [...revalidations.keys()];
      const cursor = keys.indexOf(meta.revalidationFolderCursor ?? '');
      const ordered = [...keys.slice(cursor + 1), ...keys.slice(0, cursor + 1)];
      let revalidationsLeft = MAX_BODY_REVALIDATIONS_PER_RUN;
      while (revalidationsLeft > 0 && !signal.aborted) {
        let progressed = false;
        for (const folderKey of ordered) {
          const work = revalidations.get(folderKey)?.shift();
          if (!work) continue;
          if (await this.scheduleBody(work, queue, commit, signal, scanEpoch)) {
            revalidationsLeft--;
            await this.writer.setRevalidationCursor(folderKey);
          }
          progressed = true;
          if (revalidationsLeft === 0 || signal.aborted) break;
        }
        if (!progressed) break;
      }
      await queue.drain();
      await commit.drain();
      if (!signal.aborted) {
        await this.writer.setIndexStrategy('ngram');
        await this.writer.rebuildPostings(signal);
      }
      if (!signal.aborted) {
        await this.writer.updateMeta({
          ...(completedFolders ? { lastCheckedAtMs: Date.now() } : {}),
          lastErrorCode: failures.size ? 'folder_scan_failed' : null,
          failedFolders: [...failures.values()].slice(0, 20),
          ...(!temporaryFailures || completedFolders
            ? { consecutiveErrors: 0, nextRetryAtMs: null }
            : {}),
          discoveredCount: discovered,
        });
        if (temporaryFailures && !completedFolders) throw new Error('folder_scan_failed');
      }
    } finally {
      performanceRecorder.record(
        'sync.scan',
        Math.max(
          0,
          (typeof performance !== 'undefined' ? performance.now() : Date.now()) - scanStartedAt,
        ),
      );
      await queue.drain();
      queue.close();
      await commit.drain();
    }
  }
  private async scheduleBody(
    work: BodyWork,
    queue: BoundedBodyFetchQueue<void>,
    commit: BodyCommitBatch,
    signal: AbortSignal,
    scanEpoch: number,
  ): Promise<boolean> {
    const queuedAt = performance.now();
    await commit.waitForCapacity();
    queue.setConcurrency(work.isLocal && this.fastLocalFetch ? 4 : BODY_FETCH_CONCURRENCY);
    await queue.waitForCapacity(signal);
    performanceRecorder.record('sync.queue', performance.now() - queuedAt);
    if (signal.aborted) return false;
    if (this.inFlightDocIds.has(work.job.docId)) return false;
    const job = work.job.ephemeral
      ? { ...work.job, state: 'running' as const, attempts: 1 }
      : await this.scheduler.claim(work.job);
    if (!job) return false;
    this.inFlightDocIds.add(job.docId);
    const release = async (saved: boolean) => {
      this.inFlightDocIds.delete(job.docId);
      if (!job.ephemeral && !saved) await this.writer.releaseBodyClaim(job);
    };
    if (signal.aborted) {
      await release(false);
      return false;
    }
    const { document, header } = work;
    const bodyPromise = queue.enqueue(async () => {
      if (signal.aborted) {
        await release(false);
        return;
      }
      let claimValid = true;
      let renewal: Promise<void> = Promise.resolve();
      const heartbeat = job.ephemeral
        ? undefined
        : setInterval(() => {
            if (signal.aborted) return;
            renewal = renewal
              .then(async () => {
                if (!(await this.writer.renewBodyClaim(job))) claimValid = false;
              })
              .catch(() => {
                claimValid = false;
              });
          }, 30_000);
      let handedOff = false;
      const finish = async (saved: boolean) => {
        clearInterval(heartbeat);
        await renewal;
        await release(saved);
      };
      try {
        const fetched = header.headersOnly
          ? {
              generation: job.generation ?? 0,
              docNo: document.docNo,
              normalizationVersion: NORMALIZATION_VERSION,
              extractionVersion: 1,
              values: headerValues(document),
              bodyFingerprint: null,
              bodyState: { kind: 'unavailable' as const, checkedAtMs: Date.now() },
            }
          : await this.bodyIndexer.fetch(
              header.id,
              document,
              job.generation ?? 0,
              signal,
              work.includeFiles,
            );
        if (signal.aborted || !claimValid) return;
        if (
          work.isLocal &&
          (fetched.bodyState.kind === 'failed' || fetched.bodyState.kind === 'unavailable')
        ) {
          this.fastLocalFetch = false;
          queue.setConcurrency(BODY_FETCH_CONCURRENCY);
        }
        const hasAttachments =
          fetched.bodyState.kind === 'ready'
            ? fetched.values.some((value) => value.field === 'attachment')
            : null;
        const { threadHeaders, ...content } = fetched;
        commit.add({
          item: { document: { ...document, ...threadHeaders, hasAttachments }, content },
          job,
          stillCurrent: async () => {
            if (signal.aborted || !claimValid) return false;
            if (this.changeEpoch === scanEpoch) return true;
            const current = await messenger.messages.get(header.id);
            return (
              !signal.aborted &&
              current.folder?.id === document.folderKey &&
              (await this.gateway.headerFingerprint(current)) === document.headerFingerprint &&
              claimValid
            );
          },
          finish,
        });
        handedOff = true;
      } finally {
        if (!handedOff) await finish(false);
      }
    });
    commit.trackFetch(bodyPromise);
    return true;
  }
}
