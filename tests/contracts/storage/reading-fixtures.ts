import type { FolderRecord, IndexJob, StoredDocument } from '../../../src/domain/models';

export const dictionary = '令和\tレイワ\n支払\tシハライ\n';
export const folders: FolderRecord[] = ['inbox', 'archive'].map((folderKey) => ({
  folderKey,
  accountId: 'a',
  accountName: 'A',
  name: folderKey,
  path: folderKey,
  specialUse: [],
  isSelected: folderKey === 'inbox',
}));

export function mail(
  docNo: number,
  subject: string,
  kana = 'むかし',
  folderKey = 'inbox',
): StoredDocument {
  return {
    document: {
      docId: String(docNo),
      docNo,
      version: 1,
      folderKey,
      headerMessageId: null,
      headerFingerprint: 'f' + docNo,
      subject,
      sentAtMs: docNo,
      sizeBytes: 100,
      fromValues: [],
      toValues: [],
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerReadings: [{ original: subject, kana, spans: [] }],
    },
    content: {
      generation: 1,
      docNo,
      normalizationVersion: 3,
      extractionVersion: 1,
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: 'body',
      values: [
        { field: 'body', valueId: 'body:0', literalText: '保存本文', normalizedText: '保存本文' },
      ],
    },
  };
}

export function bodyJob(item: StoredDocument, scopeRevision: number): IndexJob {
  const { docId, folderKey, version } = item.document;
  return {
    jobId: docId,
    docId,
    folderKey,
    expectedVersion: version,
    scopeRevision,
    generation: 1,
    ephemeral: true,
    state: 'running',
    reason: 'revalidate',
    attempts: 1,
    nextRunAtMs: 0,
    claimToken: 'test',
    leaseExpiresAtMs: 10000,
  };
}
