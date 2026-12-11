import { deflateSync, inflateSync } from 'fflate';
import { NORMALIZATION_VERSION, normalizeForIndex } from '../search/text-normalizer';
import { headerNames } from '../search/readings';
import { isContentLevel } from '../domain/models';
import type {
  BodyState,
  ContactRecord,
  DocumentRecord,
  FolderRecord,
  IndexJob,
  IndexMeta,
  IndexedTextRecord,
  IndexedFieldValue,
  MailboxValue,
} from '../domain/models';

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('storage_record_invalid');
  return value as Record<string, unknown>;
}
function check(condition: boolean): void {
  if (!condition) throw new Error('storage_record_invalid');
}
function count(value: unknown, minimum = 0): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
}
function nullableText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}
function nullableTime(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}
function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string');
}
function mailboxes(value: unknown): readonly MailboxValue[] {
  check(Array.isArray(value));
  return (value as unknown[]).map((item) => {
    const row = object(item);
    check(
      typeof row.headerText === 'string' &&
        (row.recipientKind === undefined ||
          row.recipientKind === 'to' ||
          row.recipientKind === 'cc' ||
          row.recipientKind === 'bcc') &&
        nullableText(row.displayName) &&
        nullableText(row.address),
    );
    return item as MailboxValue;
  });
}
function validateHeaderReadings(rows: unknown, document: DocumentRecord): void {
  if (!Array.isArray(rows)) throw new Error('storage_record_invalid');
  const names = headerNames(document);
  check(rows.length === names.length);
  for (let i = 0; i < rows.length; i++) {
    const { original, kana, spans } = object(rows[i]);
    if (original !== names[i] || typeof kana !== 'string' || !Array.isArray(spans))
      throw new Error('storage_record_invalid');
    let kanaEnd = 0;
    let surfaceEnd = 0;
    for (const span of spans as unknown[]) {
      if (!Array.isArray(span) || span.length !== 4) throw new Error('storage_record_invalid');
      const [from, until, start, stop] = span as [number, number, number, number];
      // Between explicit spans each UTF-16 unit maps to one normalized surface unit.
      check(
        count(from, kanaEnd) &&
          count(until, from) &&
          until <= kana.length &&
          count(start, surfaceEnd) &&
          start - surfaceEnd === from - kanaEnd &&
          count(stop, start + 1),
      );
      kanaEnd = until;
      surfaceEnd = stop;
    }
  }
}

export function decodeDocument(value: unknown): DocumentRecord {
  const row = object(value);
  check(
    typeof row.docId === 'string' &&
      row.docId.length > 0 &&
      count(row.docNo, 1) &&
      count(row.version, 1) &&
      typeof row.folderKey === 'string' &&
      nullableText(row.headerMessageId) &&
      nullableTime(row.sentAtMs) &&
      typeof row.subject === 'string' &&
      (row.sizeBytes === null || count(row.sizeBytes)) &&
      typeof row.isRead === 'boolean' &&
      typeof row.isFlagged === 'boolean' &&
      (row.hasAttachments === null || typeof row.hasAttachments === 'boolean') &&
      typeof row.headerFingerprint === 'string',
  );
  check(
    (row.threadKey === undefined || typeof row.threadKey === 'string') &&
      (row.inReplyTo === undefined || nullableText(row.inReplyTo)) &&
      (row.references === undefined ||
        (Array.isArray(row.references) && row.references.every((id) => typeof id === 'string'))),
  );
  if (row.syncState !== undefined) {
    const summary = object(row.syncState);
    check(
      count(summary.generation, 1) &&
        count(summary.normalizationVersion, 1) &&
        count(summary.extractionVersion, 1) &&
        nullableText(summary.bodyFingerprint),
    );
    decodeBodyState(summary.bodyState);
    if (summary.verificationState !== undefined) decodeBodyState(summary.verificationState);
  }
  mailboxes(row.fromValues);
  mailboxes(row.toValues);
  if (row.headerReadingVersion !== undefined)
    check(count(row.headerReadingVersion, 1) && row.headerReadings !== undefined);
  if (row.headerReadings !== undefined)
    validateHeaderReadings(row.headerReadings, value as DocumentRecord);
  return value as DocumentRecord;
}
// The compound date indexes also include docNo, preserving the order of tied dates.
export function encodeDocument(document: DocumentRecord) {
  return { ...document, sortDate: document.sentAtMs === null ? Infinity : -document.sentAtMs };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function encodeContent(content: IndexedTextRecord) {
  return {
    ...content,
    textFormat: 2,
    normalizationVersion: NORMALIZATION_VERSION,
    values: content.values.map(
      ({ field, valueId, sourceName, literalText, quoteHeaderRanges, quoteBodyRanges }) => {
        const attributes = {
          field,
          valueId,
          ...(quoteBodyRanges ? { quoteBodyRanges } : {}),
          ...(quoteHeaderRanges ? { quoteHeaderRanges } : {}),
          ...(sourceName === undefined ? {} : { sourceName }),
        };
        // UTF-8 would replace an unpaired surrogate. Keep such strings in their original form.
        if (literalText.length >= 4096 && !/[\uD800-\uDFFF]/u.test(literalText)) {
          const bytes = encoder.encode(literalText);
          const compressed = deflateSync(bytes, { level: 1 });
          if (compressed.length < bytes.length) return { ...attributes, compressed };
        }
        return { ...attributes, literalText };
      },
    ),
  };
}

export function decodeContent(value: unknown): IndexedTextRecord {
  const row = object(value);
  check(
    count(row.generation, 1) &&
      count(row.docNo, 1) &&
      count(row.normalizationVersion, 1) &&
      count(row.extractionVersion, 1) &&
      nullableText(row.bodyFingerprint) &&
      (row.skippedFiles === undefined || count(row.skippedFiles)) &&
      Array.isArray(row.values),
  );
  const compact = row.textFormat === 2;
  const values = (row.values as unknown[]).map((item): IndexedFieldValue => {
    const field = object(item);
    check(
      ['subject', 'from', 'to', 'body', 'attachment', 'file'].includes(String(field.field)) &&
        typeof field.valueId === 'string' &&
        (field.sourceName === undefined || typeof field.sourceName === 'string') &&
        (typeof field.literalText === 'string' ||
          (compact && field.compressed instanceof Uint8Array)) &&
        (compact || typeof field.normalizedText === 'string'),
    );
    const ranges = field.quoteHeaderRanges;
    for (const ranges of [field.quoteHeaderRanges, field.quoteBodyRanges])
      check(
        ranges === undefined ||
          (field.field === 'body' &&
            Array.isArray(ranges) &&
            ranges.length % 2 === 0 &&
            ranges.every(
              (n: unknown, i: number) =>
                typeof n === 'number' &&
                count(n) &&
                (i === 0 || n >= ranges[i - 1]) &&
                (typeof field.literalText !== 'string' || n <= field.literalText.length),
            )),
      );
    const valueId = field.valueId as string;
    const kind =
      field.field === 'body' && valueId.startsWith('file:')
        ? 'file'
        : (field.field as IndexedFieldValue['field']);
    let literal = field.literalText as string | undefined;
    let normalized =
      !compact && row.normalizationVersion === NORMALIZATION_VERSION
        ? (field.normalizedText as string)
        : undefined;
    return {
      field: kind,
      valueId,
      ...(field.quoteBodyRanges === undefined
        ? {}
        : { quoteBodyRanges: field.quoteBodyRanges as number[] }),
      ...(ranges === undefined ? {} : { quoteHeaderRanges: ranges as number[] }),
      ...(field.sourceName === undefined ? {} : { sourceName: field.sourceName as string }),
      get literalText() {
        return (literal ??= decoder.decode(inflateSync(field.compressed as Uint8Array)));
      },
      get normalizedText() {
        return (normalized ??= normalizeForIndex(this.literalText));
      },
    };
  });
  decodeBodyState(row.bodyState);
  if (row.verificationState !== undefined) decodeBodyState(row.verificationState);
  return { ...(value as IndexedTextRecord), normalizationVersion: NORMALIZATION_VERSION, values };
}
export function decodeBodyState(value: unknown): BodyState {
  const state = object(value);
  switch (state.kind) {
    case 'pending':
      break;
    case 'ready':
      check(count(state.indexedAtMs));
      break;
    case 'failed':
      check(typeof state.errorCode === 'string' && count(state.checkedAtMs));
      break;
    case 'encrypted':
    case 'unavailable':
      check(count(state.checkedAtMs));
      break;
    default:
      throw new Error('storage_record_invalid');
  }
  return value as BodyState;
}
export function decodeMeta(value: unknown): IndexMeta {
  const row = object(value);
  check(
    row.pauseReason === undefined ||
      row.pauseReason === null ||
      row.pauseReason === 'user' ||
      row.pauseReason === 'error',
  );
  check(row.consecutiveErrors === undefined || count(row.consecutiveErrors));
  check(row.nextRetryAtMs === undefined || nullableTime(row.nextRetryAtMs));
  if (row.failedFolders !== undefined) {
    check(Array.isArray(row.failedFolders) && row.failedFolders.length <= 20);
    for (const entry of row.failedFolders as unknown[]) {
      const folder = object(entry);
      check(
        typeof folder.folderKey === 'string' &&
          typeof folder.folderName === 'string' &&
          (folder.code === 'folder_scan_failed' || folder.code === 'folder_missing') &&
          count(folder.failedAtMs),
      );
    }
  }
  check(row.orderRevision === undefined || count(row.orderRevision));
  check(row.contentLevel === undefined || isContentLevel(row.contentLevel));
  if (row.postingsBuild !== undefined && row.postingsBuild !== null) {
    const build = object(row.postingsBuild);
    check(
      count(build.generation, 1) &&
        nullableText(build.cursor) &&
        count(build.processed) &&
        count(build.total) &&
        Number(build.processed) <= Number(build.total),
    );
  }
  check(row.aliasesRevision === undefined || count(row.aliasesRevision));
  check(row.contactsRevision === undefined || count(row.contactsRevision));
  check(row.postingsGeneration === undefined || count(row.postingsGeneration, 1));
  check(
    row.indexPhase === undefined ||
      ['idle', 'fetching', 'indexing', 'ready'].includes(String(row.indexPhase)),
  );
  check(
    (row.revalidationFolderCursor === undefined ||
      typeof row.revalidationFolderCursor === 'string') &&
      count(row.revision) &&
      count(row.scopeRevision) &&
      count(row.generation, 1) &&
      count(row.nextDocNo, 1) &&
      typeof row.isPaused === 'boolean' &&
      typeof row.isRunning === 'boolean' &&
      count(row.discoveredCount) &&
      nullableTime(row.lastCheckedAtMs) &&
      (row.lastErrorCode === undefined || nullableText(row.lastErrorCode)) &&
      (row.indexStrategy === undefined ||
        row.indexStrategy === 'text' ||
        row.indexStrategy === 'ngram') &&
      (row.postingsNormalizationVersion === undefined ||
        count(row.postingsNormalizationVersion, 1)) &&
      (row.postingsComplete === undefined || typeof row.postingsComplete === 'boolean') &&
      (row.postingsBuildCursor === undefined || nullableText(row.postingsBuildCursor)),
  );
  return {
    ...(value as IndexMeta),
    indexStrategy:
      row.indexStrategy === undefined ? 'ngram' : (row.indexStrategy as IndexMeta['indexStrategy']),
    postingsComplete:
      row.postingsComplete === undefined
        ? row.indexStrategy === undefined
        : (row.postingsComplete as boolean),
    postingsBuildCursor:
      row.postingsBuildCursor === undefined ? null : (row.postingsBuildCursor as string | null),
  };
}
export function decodeFolder(value: unknown): FolderRecord {
  const row = object(value);
  check(
    typeof row.folderKey === 'string' &&
      typeof row.accountName === 'string' &&
      typeof row.name === 'string' &&
      typeof row.isSelected === 'boolean',
  );
  // FolderChoiceだけを受け取るwriter契約にも対応し、API由来の詳細は実呼出しで保持する。
  check(row.accountId === undefined || typeof row.accountId === 'string');
  check(row.path === undefined || typeof row.path === 'string');
  check(row.specialUse === undefined || strings(row.specialUse));
  return {
    folderKey: row.folderKey as string,
    accountName: row.accountName as string,
    name: row.name as string,
    isSelected: row.isSelected as boolean,
    accountId: typeof row.accountId === 'string' ? row.accountId : '',
    path: typeof row.path === 'string' ? row.path : '',
    specialUse: row.specialUse === undefined ? [] : (row.specialUse as readonly string[]),
  };
}
export function decodeContact(value: unknown): ContactRecord {
  const row = object(value);
  check(typeof row.contactId === 'string' && strings(row.names) && strings(row.addresses));
  return value as ContactRecord;
}
export function decodeJob(value: unknown): IndexJob {
  const row = object(value);
  check(
    (row.folderKey === undefined || typeof row.folderKey === 'string') &&
      typeof row.jobId === 'string' &&
      typeof row.docId === 'string' &&
      count(row.expectedVersion, 1) &&
      count(row.scopeRevision) &&
      ['queued', 'running', 'retry_wait', 'completed', 'failed'].includes(String(row.state)) &&
      nullableText(row.claimToken) &&
      count(row.attempts) &&
      count(row.nextRunAtMs) &&
      (row.leaseExpiresAtMs === undefined || nullableTime(row.leaseExpiresAtMs)) &&
      (row.generation === undefined || count(row.generation, 1)) &&
      (row.reason === undefined ||
        ['initial', 'retry', 'revalidate', 'duplicate'].includes(String(row.reason))),
  );
  return value as IndexJob;
}

export function documentSyncState(
  content: IndexedTextRecord,
): NonNullable<DocumentRecord['syncState']> {
  return {
    generation: content.generation,
    normalizationVersion: content.normalizationVersion,
    extractionVersion: content.extractionVersion,
    ...(content.emptyBodyChecked ? { emptyBodyChecked: true } : {}),
    ...(content.skippedFiles === undefined ? {} : { skippedFiles: content.skippedFiles }),
    bodyState: content.bodyState,
    bodyFingerprint: content.bodyFingerprint,
    ...(content.verificationState === undefined
      ? {}
      : { verificationState: content.verificationState }),
  };
}
