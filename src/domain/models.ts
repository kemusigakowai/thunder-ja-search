/** 通常検索は互換正規化、原文検索は復号・抽出後の文字列を照合する。 */
export type SearchMode = 'normalized' | 'kana' | 'literal';

export function isSearchMode(value: unknown): value is SearchMode {
  return value === 'normalized' || value === 'kana' || value === 'literal';
}
export type ContentLevel = 'headers' | 'body' | 'files';
export function isContentLevel(value: unknown): value is ContentLevel {
  return value === 'headers' || value === 'body' || value === 'files';
}
export interface FileCoverage {
  readonly checked: number;
  readonly pending: number;
  readonly partial: number;
}
export type IndexStrategy = 'text' | 'ngram';
export type SearchField = 'subject' | 'from' | 'to' | 'body' | 'attachment' | 'file' | 'reading';
export type SortOrder = 'asc' | 'desc' | 'relevance';
export type PageSize = 20 | 50 | 100 | 200;
export function isPageSize(value: unknown): value is PageSize {
  return value === 20 || value === 50 || value === 100 || value === 200;
}
export const TARGET_FIELDS = ['subject', 'body', 'from', 'to', 'attachment', 'file'] as const;
export type TargetField = (typeof TARGET_FIELDS)[number];
export function isTargetField(value: unknown): value is TargetField {
  return TARGET_FIELDS.some((field) => value === field);
}
export type Result<T, E> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };
export interface QueryError {
  readonly code: 'invalid_query' | 'invalid_date' | 'query_too_long';
  readonly startUtf16: number;
  readonly endUtf16: number;
}
export interface SearchTerm {
  readonly field: SearchField | 'person' | null;
  readonly excluded?: boolean;
  readonly text: string;
}
export interface ParsedQuery {
  readonly emptySubject?: boolean;
  readonly terms: readonly SearchTerm[];
  readonly fromInclusiveMs: number | null;
  readonly toExclusiveMs: number | null;
}
export interface SearchFilters {
  readonly excludeQuotes?: boolean;
  readonly excludeSignatures?: boolean;
  readonly targetFields?: readonly SearchField[];
  readonly folderKeys: readonly string[];
  readonly fromInclusiveMs: number | null;
  readonly toExclusiveMs: number | null;
  readonly isRead: boolean | null;
  readonly isFlagged: boolean | null;
  readonly hasAttachments: boolean | null;
}
export const EMPTY_FILTERS: SearchFilters = {
  folderKeys: [],
  fromInclusiveMs: null,
  toExclusiveMs: null,
  isRead: null,
  isFlagged: null,
  hasAttachments: null,
};
export interface MailboxValue {
  readonly recipientKind?: 'to' | 'cc' | 'bcc';
  readonly headerText: string;
  readonly displayName: string | null;
  readonly address: string | null;
}
export interface DocumentSyncState {
  readonly emptyBodyChecked?: boolean;
  readonly skippedFiles?: number;
  readonly generation: number;
  readonly normalizationVersion: number;
  readonly extractionVersion: number;
  readonly bodyState: BodyState;
  readonly verificationState?: BodyState;
  readonly bodyFingerprint: string | null;
}
export interface HeaderReading {
  readonly original: string;
  readonly kana: string;
  /** Kana and normalized-header UTF-16 bounds for dictionary words and non-unit segments. */
  readonly spans: readonly (readonly [number, number, number, number])[];
}

export interface ThreadHeaders {
  readonly references: readonly string[];
  readonly inReplyTo: string | null;
  readonly threadKey: string;
}

export interface DocumentRecord extends Partial<ThreadHeaders> {
  readonly headerReadingVersion?: number;
  readonly headerReadings?: readonly HeaderReading[];
  readonly syncState?: DocumentSyncState;
  readonly docId: string;
  readonly docNo: number;
  readonly folderKey: string;
  readonly version: number;
  readonly headerMessageId: string | null;
  readonly sentAtMs: number | null;
  readonly subject: string;
  readonly fromValues: readonly MailboxValue[];
  readonly toValues: readonly MailboxValue[];
  readonly sizeBytes: number | null;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly hasAttachments: boolean | null;
  readonly headerFingerprint: string;
}
export type BodyState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'ready'; readonly indexedAtMs: number }
  | { readonly kind: 'unavailable'; readonly checkedAtMs: number }
  | { readonly kind: 'failed'; readonly errorCode: string; readonly checkedAtMs: number }
  | { readonly kind: 'encrypted'; readonly checkedAtMs: number };
export interface IndexedFieldValue {
  readonly field: SearchField;
  readonly valueId: string;
  readonly sourceName?: string;
  readonly quoteBodyRanges?: readonly number[];
  readonly quoteHeaderRanges?: readonly number[];
  readonly literalText: string;
  readonly normalizedText: string;
}
export interface IndexedTextRecord {
  readonly emptyBodyChecked?: boolean;
  readonly skippedFiles?: number;
  readonly verificationState?: BodyState;
  readonly generation: number;
  readonly docNo: number;
  readonly normalizationVersion: number;
  readonly extractionVersion: number;
  readonly values: readonly IndexedFieldValue[];
  readonly bodyState: BodyState;
  readonly bodyFingerprint: string | null;
}
export interface StoredDocument {
  /** Search projection; the stored body can still supply a visible snippet. */
  readonly bodyOmitted?: true;
  readonly document: DocumentRecord;
  readonly content: IndexedTextRecord;
}
export interface ContactRecord {
  readonly contactId: string;
  readonly names: readonly string[];
  readonly addresses: readonly string[];
}
export interface MimePart {
  readonly contentType: string;
  readonly decryptionStatus?: 'none' | 'skipped' | 'fail' | 'success';
  readonly body?: string;
  readonly name?: string;
  readonly partName?: string;
  readonly size?: number;
  readonly headers?: Readonly<Record<string, readonly string[]>>;
  readonly parts?: readonly MimePart[];
}
export interface FolderChoice {
  readonly folderKey: string;
  readonly accountName: string;
  readonly name: string;
  readonly isSelected: boolean;
}
export interface FolderRecord extends FolderChoice {
  readonly accountId: string;
  readonly path: string;
  readonly specialUse: readonly string[];
}
export type PauseReason = 'user' | 'error';
export interface FailedFolderRecord {
  readonly folderKey: string;
  readonly folderName: string;
  readonly code: 'folder_scan_failed' | 'folder_missing';
  readonly failedAtMs: number;
}
export interface IndexRecoveryState {
  readonly pauseReason?: PauseReason | null;
  readonly consecutiveErrors?: number;
  readonly nextRetryAtMs?: number | null;
  readonly failedFolders?: readonly FailedFolderRecord[];
}
export interface IndexStatus extends IndexRecoveryState {
  readonly storageBackend?: 'sqlite' | 'indexeddb';
  readonly pendingClearBackends?: readonly ('sqlite' | 'indexeddb')[];
  readonly contentLevel?: ContentLevel;
  readonly fileCoverage?: FileCoverage;
  readonly revision?: number;
  readonly generation?: number;
  readonly isNgramReady?: boolean;
  readonly phase?: 'idle' | 'fetching' | 'indexing' | 'ready';
  readonly indexedDocumentCount?: number;
  readonly indexDocumentTotal?: number;
  readonly isRebuilding?: boolean;
  readonly recheckFailedCount?: number;
  readonly retryWaitingCount?: number;
  readonly lastErrorCode?: string | null;
  readonly documentCount: number;
  readonly readyCount: number;
  readonly pendingCount: number;
  readonly failedCount: number;
  readonly encryptedCount: number;
  readonly unavailableCount: number;
  readonly isRunning: boolean;
  readonly isPaused: boolean;
  readonly discoveredCount: number;
  readonly lastCheckedAtMs: number | null;
}
export interface PostingsBuild {
  readonly generation: number;
  readonly cursor: string | null;
  readonly processed: number;
  readonly total: number;
}
export interface IndexMeta extends IndexRecoveryState {
  readonly contactsRevision?: number;
  readonly aliasesRevision?: number;
  readonly orderRevision?: number;
  readonly contentLevel?: ContentLevel;
  readonly postingsGeneration?: number;
  readonly postingsBuild?: PostingsBuild | null;
  readonly indexPhase?: 'idle' | 'fetching' | 'indexing' | 'ready';
  readonly postingsNormalizationVersion?: number;
  readonly revalidationFolderCursor?: string;
  readonly indexStrategy: IndexStrategy;
  readonly postingsComplete: boolean;
  readonly postingsBuildCursor: string | null;
  readonly lastErrorCode?: string | null;
  readonly revision: number;
  readonly scopeRevision: number;
  readonly generation: number;
  readonly nextDocNo: number;
  readonly isPaused: boolean;
  readonly isRunning: boolean;
  readonly discoveredCount: number;
  readonly lastCheckedAtMs: number | null;
}
export const INITIAL_META: IndexMeta = {
  indexStrategy: 'text',
  postingsComplete: false,
  postingsBuildCursor: null,
  lastErrorCode: null,
  revision: 0,
  scopeRevision: 0,
  generation: 1,
  nextDocNo: 1,
  isPaused: false,
  isRunning: false,
  discoveredCount: 0,
  lastCheckedAtMs: null,
};
export interface AppSettings {
  readonly defaultExcludeQuotes?: boolean;
  readonly defaultExcludeSignatures?: boolean;
  readonly defaultUseRomaji?: boolean;
  readonly pageSize: PageSize;
  readonly indexStrategy: IndexStrategy;
  readonly mode: SearchMode;
  readonly useContacts: boolean;
}
export interface HighlightRange {
  readonly startUtf16: number;
  readonly endUtf16: number;
}
export interface SearchHit {
  readonly threadMatchKind?: 'direct' | 'indirect' | 'context';
  readonly threadMatchCount?: number;
  readonly threadLeadIndex?: number;
  readonly threadDepth?: number;
  readonly threadMembers?: readonly SearchHit[];
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly hasAttachments: boolean | null;
  readonly recipientAddresses?: readonly string[];
  readonly senderAddresses?: readonly string[];
  readonly toText?: string;
  readonly matchDetails?: readonly string[];
  readonly matchDetailHighlights?: readonly (readonly HighlightRange[])[];
  readonly subjectHighlights?: readonly HighlightRange[];
  readonly toHighlights?: readonly HighlightRange[];
  readonly fromHighlights?: readonly HighlightRange[];
  readonly bodyRegion?: 'quote' | 'signature';
  readonly snippetHighlights?: readonly HighlightRange[];
  readonly docId: string;
  readonly subject: string;
  readonly sentAtMs: number | null;
  readonly fromText: string;
  readonly folderName: string;
  readonly snippet: string;
}
export interface SearchPage {
  readonly mailTotal?: number;
  readonly snapshotRevision: number;
  readonly cursor: string;
  readonly pageIndex: number;
  readonly hits: readonly SearchHit[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly status: IndexStatus;
}
export interface ConditionToken {
  field: string;
  value: string;
}
export interface StructuredQuery {
  freeTerms: string[];
  tokens: ConditionToken[];
}
export interface SearchPayload {
  readonly groupThreads?: boolean;
  readonly includeSnippets?: boolean;
  readonly romaji?: boolean;
  readonly sortOrder?: SortOrder;
  readonly pageSize?: PageSize;
  readonly structuredQuery?: StructuredQuery;
  readonly preview?: boolean;
  readonly text: string;
  readonly mode: SearchMode;
  readonly filters: SearchFilters;
  readonly useContacts: boolean;
}
export interface IndexJob {
  readonly ephemeral?: true;
  readonly folderKey?: string;
  readonly jobId: string;
  readonly docId: string;
  readonly expectedVersion: number;
  readonly scopeRevision: number;
  readonly state: 'queued' | 'running' | 'retry_wait' | 'completed' | 'failed';
  readonly leaseExpiresAtMs?: number | null;
  readonly generation?: number;
  readonly reason?: 'initial' | 'retry' | 'revalidate' | 'duplicate';
  readonly claimToken: string | null;
  readonly attempts: number;
  readonly nextRunAtMs: number;
}
