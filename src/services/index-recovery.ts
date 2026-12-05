import { clearedIndexErrors, fatalIndexError, RETRY_ALARM } from '../domain/index-recovery';
import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import type { IndexMutationWriter } from '../storage/index-mutation-writer';
export { clearedIndexErrors, fatalIndexError, RETRY_ALARM };

const delays = [30_000, 120_000, 600_000];

export async function scheduleIndexFailure(
  reader: Pick<IndexedDbIndexReader, 'readMeta'>,
  writer: Pick<IndexMutationWriter, 'updateMeta'>,
  error: unknown,
): Promise<void> {
  const meta = await reader.readMeta();
  if (meta.isPaused) return;
  const consecutiveErrors = (meta.consecutiveErrors ?? 0) + 1;
  const fatal = fatalIndexError(error);
  const delay = delays[consecutiveErrors - 1];
  const nextRetryAtMs = fatal || delay === undefined ? null : Date.now() + delay;
  await writer.updateMeta({
    consecutiveErrors,
    nextRetryAtMs,
    lastErrorCode:
      fatal ??
      (nextRetryAtMs && error instanceof Error && error.message === 'folder_scan_failed'
        ? 'folder_scan_failed'
        : 'index_update_failed'),
    isRunning: false,
    isPaused: nextRetryAtMs === null,
    pauseReason: nextRetryAtMs === null ? 'error' : null,
  });
  if (nextRetryAtMs !== null) await messenger.alarms.create(RETRY_ALARM, { when: nextRetryAtMs });
  else await messenger.alarms?.clear?.(RETRY_ALARM);
}

export async function restoreIndexSchedule(
  reader: Pick<IndexedDbIndexReader, 'readMeta'>,
  writer: Pick<IndexMutationWriter, 'updateMeta'>,
  startup: boolean,
) {
  const meta = await reader.readMeta();
  if (
    startup &&
    meta.isPaused &&
    meta.pauseReason === 'error' &&
    !fatalIndexError(meta.lastErrorCode)
  )
    await writer.updateMeta({ ...clearedIndexErrors, isPaused: false });
  else if (!meta.isPaused && meta.nextRetryAtMs && meta.nextRetryAtMs > Date.now())
    await messenger.alarms.create(RETRY_ALARM, { when: meta.nextRetryAtMs });
}
