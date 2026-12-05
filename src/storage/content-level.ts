import type { ContentLevel, StoredDocument } from '../domain/models';
import { documentSyncState } from './record-decoders';

/** Enforce the active scope on both newly fetched content and previously stored rows. */
export function limitStoredContent(row: StoredDocument, level?: ContentLevel): StoredDocument {
  const { document, content } = row;
  const encrypted = content.bodyState.kind === 'encrypted';
  if ((!level || level === 'files') && !encrypted) return row;
  const headers = level === 'headers' || encrypted;
  const keep = (value: (typeof content.values)[number]) =>
    headers
      ? value.field === 'subject' || value.field === 'from' || value.field === 'to'
      : value.field !== 'file' && !(value.field === 'body' && value.valueId.startsWith('file:'));
  if (
    content.extractionVersion === 1 &&
    content.skippedFiles === undefined &&
    (!headers ||
      (document.hasAttachments === null &&
        content.bodyFingerprint === null &&
        (content.bodyState.kind === 'pending' || encrypted) &&
        !content.verificationState &&
        !content.emptyBodyChecked)) &&
    content.values.every(keep)
  )
    return row;
  const next: StoredDocument['content'] = {
    generation: content.generation,
    docNo: content.docNo,
    normalizationVersion: content.normalizationVersion,
    extractionVersion: 1,
    ...(!headers && content.emptyBodyChecked ? { emptyBodyChecked: true } : {}),
    bodyFingerprint: headers ? null : content.bodyFingerprint,
    bodyState: headers && !encrypted ? { kind: 'pending' } : content.bodyState,
    ...(!headers && content.verificationState
      ? { verificationState: content.verificationState }
      : {}),
    values: content.values.filter(keep),
  };
  return {
    document: {
      ...document,
      hasAttachments: headers ? null : document.hasAttachments,
      syncState: documentSyncState(next),
    },
    content: next,
  };
}
