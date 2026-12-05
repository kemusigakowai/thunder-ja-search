import type { DocumentRecord, FileCoverage, StoredDocument } from '../domain/models';
import { requestValue } from './index-database';
import { decodeDocument } from './record-decoders';

export interface FolderCounts {
  readonly fileCoverage?: FileCoverage;
  readonly recheckFailed?: number;
  readonly folderKey: string;
  readonly documentCount: number;
  readonly ready: number;
  readonly pending: number;
  readonly failed: number;
  readonly unavailable: number;
  readonly encrypted: number;
}
export function decodeFolderCounts(value: unknown): FolderCounts {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('folderKey' in value) ||
    typeof value.folderKey !== 'string'
  )
    throw new Error('storage_record_invalid');
  for (const key of ['documentCount', 'ready', 'pending', 'failed', 'unavailable', 'encrypted']) {
    if (!(key in value)) throw new Error('storage_record_invalid');
    const count: unknown = Reflect.get(value, key);
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      throw new Error('storage_record_invalid');
  }
  if (
    'recheckFailed' in value &&
    (typeof value.recheckFailed !== 'number' ||
      !Number.isSafeInteger(value.recheckFailed) ||
      value.recheckFailed < 0)
  )
    throw new Error('storage_record_invalid');
  if ('fileCoverage' in value) {
    const coverage = value.fileCoverage;
    if (typeof coverage !== 'object' || coverage === null)
      throw new Error('storage_record_invalid');
    for (const key of ['checked', 'pending', 'partial']) {
      const count: unknown = Reflect.get(coverage, key);
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
        throw new Error('storage_record_invalid');
    }
  }
  return value as FolderCounts;
}
export function emptyFileCoverage() {
  return { checked: 0, pending: 0, partial: 0 };
}
function fileState(doc: DocumentRecord): keyof FileCoverage | undefined {
  if (doc.hasAttachments !== true) return undefined;
  if ((doc.syncState?.extractionVersion ?? 0) < 2 || doc.syncState?.bodyState.kind !== 'ready')
    return 'pending';
  return doc.syncState.skippedFiles ? 'partial' : 'checked';
}
function countFiles(
  counts: ReturnType<typeof emptyFileCoverage>,
  doc: DocumentRecord,
  delta: number,
) {
  const state = fileState(doc);
  if (state !== undefined) counts[state] += delta;
  if (state === 'partial') counts.checked += delta;
}

/** 旧版で作成されたフォルダーの添付検査件数を、本文を読まずに集計する。 */
export async function legacyFileCoverage(store: IDBObjectStore, folders: readonly string[]) {
  const counts = new Map(folders.map((folder) => [folder, emptyFileCoverage()]));
  if (counts.size === 0) return counts;
  let start: IDBKeyRange | undefined;
  for (;;) {
    const rows: unknown[] = await requestValue(store.getAll(start, 512));
    let lastDocId: string | undefined;
    for (const raw of rows) {
      const doc = decodeDocument(raw);
      const count = counts.get(doc.folderKey);
      if (count !== undefined) countFiles(count, doc, 1);
      lastDocId = doc.docId;
    }
    if (rows.length < 512 || lastDocId === undefined) return counts;
    start = IDBKeyRange.lowerBound(lastDocId, true);
  }
}

function recheckFailed(item: StoredDocument): number {
  return item.content.bodyState.kind === 'ready' &&
    (item.content.verificationState?.kind === 'failed' ||
      item.content.verificationState?.kind === 'unavailable')
    ? 1
    : 0;
}
export async function adjustFolderCounts(
  tx: IDBTransaction,
  old: StoredDocument | undefined,
  next: StoredDocument | undefined,
  batch?: Map<string, FolderCounts>,
): Promise<void> {
  if (
    old !== undefined &&
    next !== undefined &&
    old.document.folderKey === next.document.folderKey &&
    old.content.bodyState.kind === next.content.bodyState.kind &&
    recheckFailed(old) === recheckFailed(next) &&
    fileState(old.document) === fileState(next.document)
  ) {
    return;
  }
  const adjust = async (
    folderKey: string,
    before: StoredDocument | undefined,
    after: StoredDocument | undefined,
  ): Promise<void> => {
    const store = tx.objectStore('folderCounts');
    const raw: unknown = batch?.get(folderKey) ?? (await requestValue(store.get(folderKey)));
    const current: FolderCounts =
      raw === undefined
        ? {
            folderKey,
            fileCoverage: emptyFileCoverage(),
            documentCount: 0,
            ready: 0,
            pending: 0,
            failed: 0,
            unavailable: 0,
            encrypted: 0,
          }
        : decodeFolderCounts(raw);
    const coverage = current.fileCoverage && { ...current.fileCoverage };
    const updated = { ...current, ...(coverage ? { fileCoverage: coverage } : {}) };
    if (before) {
      updated.documentCount--;
      updated[before.content.bodyState.kind]--;
      if (coverage) countFiles(coverage, before.document, -1);
    }
    if (after) {
      updated.documentCount++;
      updated[after.content.bodyState.kind]++;
      if (coverage) countFiles(coverage, after.document, 1);
    }
    const recheckDelta = (after ? recheckFailed(after) : 0) - (before ? recheckFailed(before) : 0);
    if (recheckDelta) updated.recheckFailed = (current.recheckFailed ?? 0) + recheckDelta;
    decodeFolderCounts(updated);
    if (batch) batch.set(folderKey, updated);
    else store.put(updated);
  };
  if (old && next && old.document.folderKey === next.document.folderKey) {
    await adjust(old.document.folderKey, old, next);
    return;
  }
  if (old) await adjust(old.document.folderKey, old, undefined);
  if (next) await adjust(next.document.folderKey, undefined, next);
}
