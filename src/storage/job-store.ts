import type { IndexJob, IndexMeta, StoredDocument } from '../domain/models';
import { requestValue, withWriteTransaction, readIndexMeta } from './index-database';
import { decodeDocument, decodeFolder, decodeJob } from './record-decoders';

export async function canCommitJob(
  tx: IDBTransaction,
  job: IndexJob,
  item: StoredDocument,
  meta: IndexMeta,
  now: number,
): Promise<boolean> {
  if (
    meta.isPaused ||
    item.document.docId !== job.docId ||
    job.generation !== meta.generation ||
    job.scopeRevision !== meta.scopeRevision
  )
    return false;
  if (job.ephemeral) {
    const folder = await requestValue(tx.objectStore('folderStates').get(item.document.folderKey));
    return (
      job.folderKey === item.document.folderKey &&
      folder !== undefined &&
      decodeFolder(folder).isSelected
    );
  }
  const [rawJob, rawFolder]: unknown[] = await Promise.all([
    requestValue(tx.objectStore('jobs').get(job.jobId)),
    requestValue(tx.objectStore('folderStates').get(item.document.folderKey)),
  ]);
  const claimed = rawJob === undefined ? undefined : decodeJob(rawJob);
  return !!(
    claimed?.state === 'running' &&
    job.claimToken &&
    claimed.claimToken === job.claimToken &&
    claimed.expectedVersion === job.expectedVersion &&
    claimed.scopeRevision === job.scopeRevision &&
    claimed.generation === meta.generation &&
    (claimed.leaseExpiresAtMs ?? 0) > now &&
    rawFolder !== undefined &&
    decodeFolder(rawFolder).isSelected
  );
}

/** API一時IDを含まないジョブをclaimし、有効leaseの二重取得を防ぐ。 */
export async function claimBodyJob(
  db: IDBDatabase,
  job: IndexJob,
  leaseMs = 120_000,
  now = Date.now(),
): Promise<IndexJob | undefined> {
  decodeJob(job);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || !Number.isSafeInteger(now) || now < 0)
    throw new Error('invalid_job_lease');
  return withWriteTransaction(db, ['jobs', 'documents', 'meta', 'folderStates'], async (tx) => {
    const meta = await readIndexMeta(tx);
    const rawDocument: unknown = await requestValue(tx.objectStore('documents').get(job.docId));
    const document = rawDocument === undefined ? undefined : decodeDocument(rawDocument);
    const rawFolder: unknown = document
      ? await requestValue(tx.objectStore('folderStates').get(document.folderKey))
      : undefined;
    if (
      !document ||
      document.version !== job.expectedVersion ||
      meta.scopeRevision !== job.scopeRevision ||
      (job.generation !== undefined && job.generation !== meta.generation) ||
      meta.isPaused ||
      rawFolder === undefined ||
      !decodeFolder(rawFolder).isSelected
    ) {
      return undefined;
    }
    const raw: unknown = await requestValue(tx.objectStore('jobs').get(job.jobId));
    const old = raw === undefined ? undefined : decodeJob(raw);
    if (
      old &&
      ((old.state === 'running' && (old.leaseExpiresAtMs ?? 0) > now) ||
        ((old.state === 'queued' || old.state === 'retry_wait') && old.nextRunAtMs > now) ||
        old.state === 'failed')
    ) {
      return undefined;
    }
    const claimed: IndexJob = {
      ...job,
      folderKey: document.folderKey,
      generation: meta.generation,
      state: 'running',
      claimToken: crypto.randomUUID(),
      leaseExpiresAtMs: now + leaseMs,
      attempts: Math.min(Number.MAX_SAFE_INTEGER, (old?.attempts ?? 0) + 1),
      nextRunAtMs: now,
    };
    decodeJob(claimed);
    tx.objectStore('jobs').put(claimed);
    return claimed;
  });
}

/** 停止・所在変更で失効した取得を再投入する。新しいclaimのtokenは変更しない。 */
export async function releaseBodyClaim(
  db: IDBDatabase,
  job: IndexJob,
  now = Date.now(),
): Promise<void> {
  return withWriteTransaction(db, 'jobs', async (tx) => {
    const raw: unknown = await requestValue(tx.objectStore('jobs').get(job.jobId));
    const current = raw === undefined ? undefined : decodeJob(raw);
    if (current?.state === 'running' && current.claimToken === job.claimToken)
      tx.objectStore('jobs').put({
        ...current,
        state: 'queued',
        claimToken: null,
        leaseExpiresAtMs: null,
        attempts: Math.max(0, current.attempts - 1),
        nextRunAtMs: now,
      });
  });
}

/** 同じclaimだけを延長する。別の起動単位に回収されたtokenは復活しない。 */
export async function renewBodyClaim(
  db: IDBDatabase,
  job: IndexJob,
  leaseMs = 120_000,
  now = Date.now(),
): Promise<boolean> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || !Number.isSafeInteger(now) || now < 0)
    throw new Error('invalid_job_lease');
  return withWriteTransaction(db, ['jobs', 'documents', 'meta'], async (tx) => {
    const raw: unknown = await requestValue(tx.objectStore('jobs').get(job.jobId));
    const claimed = raw === undefined ? undefined : decodeJob(raw);
    const rawDoc: unknown = await requestValue(tx.objectStore('documents').get(job.docId));
    const document = rawDoc === undefined ? undefined : decodeDocument(rawDoc);
    const meta = await readIndexMeta(tx);
    if (
      !claimed ||
      claimed.state !== 'running' ||
      claimed.claimToken !== job.claimToken ||
      !job.claimToken ||
      !document ||
      document.version !== job.expectedVersion ||
      meta.generation !== job.generation ||
      meta.scopeRevision !== job.scopeRevision ||
      meta.isPaused
    ) {
      return false;
    }
    tx.objectStore('jobs').put({ ...claimed, leaseExpiresAtMs: now + leaseMs });
    return true;
  });
}

/** 利用者の再試行で待機・失敗ジョブを再投入する。進行中のclaimは保持する。 */
export async function resetBodyRetries(db: IDBDatabase, now = Date.now()): Promise<void> {
  return withWriteTransaction(db, 'jobs', async (tx) => {
    const rows: unknown[] = await requestValue(tx.objectStore('jobs').getAll());
    for (const raw of rows) {
      const job = decodeJob(raw);
      if (job.state !== 'running')
        tx.objectStore('jobs').put({
          ...job,
          state: 'queued',
          attempts: 0,
          claimToken: null,
          leaseExpiresAtMs: null,
          nextRunAtMs: now,
        });
    }
  });
}

export async function putJob(db: IDBDatabase, job: IndexJob): Promise<void> {
  return withWriteTransaction(db, 'jobs', (tx) => {
    tx.objectStore('jobs').put(decodeJob(job));
  });
}

export async function deleteJob(db: IDBDatabase, jobId: string): Promise<void> {
  return withWriteTransaction(db, 'jobs', (tx) => {
    tx.objectStore('jobs').delete(jobId);
  });
}
