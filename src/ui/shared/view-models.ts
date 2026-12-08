import type { SearchMode, ContentLevel, FileCoverage, PageSize } from '../../domain/models';
import { isSearchMode, isContentLevel, isPageSize } from '../../domain/models';
/** UIが通信から受け取る値。メールデータはDOMへテキストとして渡す。 */
import type {
  HighlightRange,
  IndexStrategy,
  IndexRecoveryState,
  FailedFolderRecord,
} from '../../domain/models';
import type { PerformanceStage } from '../../diagnostics/performance-recorder';

const PERFORMANCE_STAGES: readonly PerformanceStage[] = [
  'runtime.queue',
  'message.resolve',
  'message.open',
  'message.get-full',
  'body.extract',
  'body.normalize',
  'storage.commit',
  'storage.read',
  'sync.scan',
  'sync.queue',
  'search.scan',
  'search.page',
  'ui.render',
];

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
  readonly lastErrorCode: string | null;
  readonly recheckFailedCount?: number;
  readonly retryWaitingCount?: number;
}

export interface DiagnosticStage {
  readonly count: number;
  readonly totalMs: number;
  readonly totalItems: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly samples: readonly number[];
}

export interface DiagnosticsSnapshot {
  readonly version: 1;
  readonly stages: Readonly<Record<string, DiagnosticStage>>;
}

export interface FolderChoice {
  readonly accountId?: string;
  readonly path?: string;
  readonly specialUse?: readonly string[];
  readonly folderKey: string;
  readonly accountName: string;
  readonly name: string;
  readonly isSelected: boolean;
}

export interface UiSettings {
  readonly defaultExcludeQuotes?: boolean;
  readonly defaultExcludeSignatures?: boolean;
  readonly defaultUseRomaji?: boolean;
  readonly pageSize: PageSize;
  readonly mode: SearchMode;
  readonly indexStrategy: IndexStrategy;
  readonly useContacts: boolean;
}

export interface InitialState {
  readonly settings: UiSettings;
  readonly scope: readonly FolderChoice[];
  readonly status: IndexStatus;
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

export interface OpenResult {
  readonly kind: 'opened' | 'missing' | 'ambiguous';
  readonly candidates: readonly { readonly selectionToken: string; readonly label: string }[];
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalCount(value: unknown): number {
  if (value === undefined) return 0;
  if (!isCount(value)) throw new Error('invalid_response');
  return value;
}

function isTimestamp(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isFailedFolder(value: unknown): value is FailedFolderRecord {
  return (
    isObject(value) &&
    typeof value.folderKey === 'string' &&
    typeof value.folderName === 'string' &&
    isCount(value.failedAtMs) &&
    (value.code === 'folder_scan_failed' || value.code === 'folder_missing')
  );
}

export function decodeIndexStatus(value: unknown): IndexStatus {
  if (
    !isObject(value) ||
    (value.pauseReason != null && value.pauseReason !== 'user' && value.pauseReason !== 'error') ||
    (value.nextRetryAtMs != null && !isCount(value.nextRetryAtMs)) ||
    (value.failedFolders !== undefined &&
      (!Array.isArray(value.failedFolders) ||
        value.failedFolders.length > 20 ||
        !value.failedFolders.every(isFailedFolder))) ||
    !isCount(value.documentCount) ||
    !isCount(value.readyCount) ||
    !isCount(value.pendingCount) ||
    !isCount(value.failedCount) ||
    !isCount(value.encryptedCount) ||
    !isCount(value.unavailableCount) ||
    !isCount(value.discoveredCount) ||
    typeof value.isRunning !== 'boolean' ||
    typeof value.isPaused !== 'boolean' ||
    !isTimestamp(value.lastCheckedAtMs) ||
    !(
      value.lastErrorCode === undefined ||
      value.lastErrorCode === null ||
      typeof value.lastErrorCode === 'string'
    )
  ) {
    throw new Error('invalid_response');
  }
  if (
    value.phase !== undefined &&
    !['idle', 'fetching', 'indexing', 'ready'].includes(String(value.phase))
  )
    throw new Error('invalid_response');
  if (value.isRebuilding !== undefined && typeof value.isRebuilding !== 'boolean')
    throw new Error('invalid_response');
  if (value.isNgramReady !== undefined && typeof value.isNgramReady !== 'boolean')
    throw new Error('invalid_response');
  const phase =
    value.phase === 'fetching' || value.phase === 'indexing' || value.phase === 'ready'
      ? value.phase
      : 'idle';
  const pendingClearBackends =
    Array.isArray(value.pendingClearBackends) &&
    value.pendingClearBackends.every((b) => b === 'sqlite' || b === 'indexeddb')
      ? (value.pendingClearBackends as readonly ('sqlite' | 'indexeddb')[])
      : undefined;
  return {
    phase,
    ...(value.storageBackend === 'sqlite' || value.storageBackend === 'indexeddb'
      ? { storageBackend: value.storageBackend }
      : {}),
    ...(pendingClearBackends?.length ? { pendingClearBackends } : {}),
    pauseReason: value.isPaused ? (value.pauseReason ?? 'user') : null,
    nextRetryAtMs: value.nextRetryAtMs ?? null,
    consecutiveErrors: optionalCount(value.consecutiveErrors),
    failedFolders: value.failedFolders ?? [],
    ...(isContentLevel(value.contentLevel) ? { contentLevel: value.contentLevel } : {}),
    ...(isObject(value.fileCoverage) &&
    isCount(value.fileCoverage.checked) &&
    isCount(value.fileCoverage.pending) &&
    isCount(value.fileCoverage.partial)
      ? {
          fileCoverage: {
            checked: value.fileCoverage.checked,
            pending: value.fileCoverage.pending,
            partial: value.fileCoverage.partial,
          },
        }
      : {}),
    ...(isCount(value.revision) ? { revision: value.revision } : {}),
    ...(isCount(value.generation) ? { generation: value.generation } : {}),
    isNgramReady: value.isNgramReady === true,
    indexedDocumentCount: optionalCount(value.indexedDocumentCount),
    indexDocumentTotal: optionalCount(value.indexDocumentTotal),
    isRebuilding: value.isRebuilding === true,
    documentCount: value.documentCount,
    readyCount: value.readyCount,
    pendingCount: value.pendingCount,
    failedCount: value.failedCount,
    encryptedCount: value.encryptedCount,
    unavailableCount: value.unavailableCount,
    discoveredCount: value.discoveredCount,
    isRunning: value.isRunning,
    isPaused: value.isPaused,
    lastCheckedAtMs: value.lastCheckedAtMs,
    lastErrorCode: typeof value.lastErrorCode === 'string' ? value.lastErrorCode : null,
    recheckFailedCount: optionalCount(value.recheckFailedCount),
    retryWaitingCount: optionalCount(value.retryWaitingCount),
  };
}

export function decodeDiagnostics(value: unknown): DiagnosticsSnapshot {
  if (!isObject(value) || value.version !== 1 || !isObject(value.stages))
    throw new Error('invalid_response');
  const stages: Record<string, DiagnosticStage> = {};
  for (const [stage, raw] of Object.entries(value.stages)) {
    if (!(PERFORMANCE_STAGES as readonly string[]).includes(stage))
      throw new Error('invalid_response');
    if (
      !isObject(raw) ||
      !isCount(raw.count) ||
      typeof raw.totalMs !== 'number' ||
      !Number.isFinite(raw.totalMs) ||
      raw.totalMs < 0 ||
      !isCount(raw.totalItems) ||
      !(
        raw.minMs === null ||
        (typeof raw.minMs === 'number' && Number.isFinite(raw.minMs) && raw.minMs >= 0)
      ) ||
      !(
        raw.maxMs === null ||
        (typeof raw.maxMs === 'number' && Number.isFinite(raw.maxMs) && raw.maxMs >= 0)
      ) ||
      !(
        raw.p50Ms === null ||
        (typeof raw.p50Ms === 'number' && Number.isFinite(raw.p50Ms) && raw.p50Ms >= 0)
      ) ||
      !(
        raw.p95Ms === null ||
        (typeof raw.p95Ms === 'number' && Number.isFinite(raw.p95Ms) && raw.p95Ms >= 0)
      ) ||
      !Array.isArray(raw.samples) ||
      raw.samples.length > 128 ||
      raw.samples.some(
        (sample: unknown) => typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0,
      )
    )
      throw new Error('invalid_response');
    stages[stage] = {
      count: raw.count,
      totalMs: raw.totalMs,
      totalItems: raw.totalItems,
      minMs: raw.minMs,
      maxMs: raw.maxMs,
      p50Ms: raw.p50Ms,
      p95Ms: raw.p95Ms,
      samples: [...raw.samples],
    };
  }
  return { version: 1, stages };
}

export function decodeFolderChoices(value: unknown): readonly FolderChoice[] {
  if (!Array.isArray(value)) throw new Error('invalid_response');
  return value.map((entry: unknown) => {
    if (
      !isObject(entry) ||
      typeof entry.folderKey !== 'string' ||
      typeof entry.accountName !== 'string' ||
      typeof entry.name !== 'string' ||
      typeof entry.isSelected !== 'boolean'
    ) {
      throw new Error('invalid_response');
    }
    return {
      ...(typeof entry.accountId === 'string' && { accountId: entry.accountId }),
      ...(typeof entry.path === 'string' && { path: entry.path }),
      ...(Array.isArray(entry.specialUse) &&
        entry.specialUse.every((role: unknown) => typeof role === 'string') && {
          specialUse: entry.specialUse as string[],
        }),
      folderKey: entry.folderKey,
      accountName: entry.accountName,
      name: entry.name,
      isSelected: entry.isSelected,
    };
  });
}

export function decodeSettings(value: unknown): UiSettings {
  if (
    !isObject(value) ||
    !isSearchMode(value.mode) ||
    (value.pageSize !== undefined && !isPageSize(value.pageSize)) ||
    typeof value.useContacts !== 'boolean' ||
    (value.defaultExcludeQuotes !== undefined && typeof value.defaultExcludeQuotes !== 'boolean') ||
    (value.defaultExcludeSignatures !== undefined &&
      typeof value.defaultExcludeSignatures !== 'boolean') ||
    (value.defaultUseRomaji !== undefined && typeof value.defaultUseRomaji !== 'boolean') ||
    (value.indexStrategy !== undefined &&
      value.indexStrategy !== 'text' &&
      value.indexStrategy !== 'ngram')
  ) {
    throw new Error('invalid_response');
  }
  return {
    mode: value.mode,
    pageSize: isPageSize(value.pageSize) ? value.pageSize : 50,
    indexStrategy: value.indexStrategy === 'ngram' ? 'ngram' : 'text',
    useContacts: value.useContacts,
    defaultExcludeQuotes: value.defaultExcludeQuotes === true,
    defaultExcludeSignatures: value.defaultExcludeSignatures === true,
    defaultUseRomaji: value.defaultUseRomaji === true,
  };
}

export function decodeInitialState(value: unknown): InitialState {
  if (!isObject(value)) throw new Error('invalid_response');
  return {
    settings: decodeSettings(value.settings),
    scope: decodeFolderChoices(value.scope),
    status: decodeIndexStatus(value.status),
  };
}

export function decodeHighlights(value: unknown, text: string): readonly HighlightRange[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128) throw new Error('invalid_response');
  let lastEnd = 0;
  return value.map((range: unknown) => {
    if (
      !isObject(range) ||
      !isCount(range.startUtf16) ||
      !isCount(range.endUtf16) ||
      range.startUtf16 < lastEnd ||
      range.endUtf16 <= range.startUtf16 ||
      range.endUtf16 > text.length
    )
      throw new Error('invalid_response');
    lastEnd = range.endUtf16;
    return { startUtf16: range.startUtf16, endUtf16: range.endUtf16 };
  });
}

export function decodeHits(
  hits: unknown,
  maxHits = 200,
  allowThreads = true,
): readonly SearchHit[] {
  if (!Array.isArray(hits) || hits.length > maxHits) throw new Error('invalid_response');
  return hits.map((entry: unknown): SearchHit => {
    if (
      !isObject(entry) ||
      (entry.threadMatchKind !== undefined &&
        entry.threadMatchKind !== 'context' &&
        entry.threadMatchKind !== 'direct' &&
        entry.threadMatchKind !== 'indirect') ||
      (entry.threadMatchCount !== undefined &&
        !(
          typeof entry.threadMatchCount === 'number' &&
          Number.isSafeInteger(entry.threadMatchCount) &&
          entry.threadMatchCount > 0
        )) ||
      (entry.threadLeadIndex !== undefined &&
        !(
          typeof entry.threadLeadIndex === 'number' &&
          Number.isSafeInteger(entry.threadLeadIndex) &&
          entry.threadLeadIndex >= 0 &&
          Array.isArray(entry.threadMembers) &&
          entry.threadLeadIndex <= entry.threadMembers.length
        )) ||
      (entry.threadDepth !== undefined &&
        (typeof entry.threadDepth !== 'number' ||
          !Number.isSafeInteger(entry.threadDepth) ||
          entry.threadDepth < 0)) ||
      (entry.threadMembers !== undefined &&
        (!allowThreads || !Array.isArray(entry.threadMembers))) ||
      (entry.matchDetails !== undefined &&
        (!Array.isArray(entry.matchDetails) ||
          !entry.matchDetails.every((item: unknown) => typeof item === 'string'))) ||
      (entry.isRead !== undefined && typeof entry.isRead !== 'boolean') ||
      (entry.isFlagged !== undefined && typeof entry.isFlagged !== 'boolean') ||
      (entry.hasAttachments != null && typeof entry.hasAttachments !== 'boolean') ||
      typeof entry.docId !== 'string' ||
      typeof entry.subject !== 'string' ||
      !isTimestamp(entry.sentAtMs) ||
      (entry.senderAddresses !== undefined &&
        (!Array.isArray(entry.senderAddresses) ||
          !entry.senderAddresses.every((a) => typeof a === 'string'))) ||
      typeof entry.fromText !== 'string' ||
      (entry.toText !== undefined && typeof entry.toText !== 'string') ||
      typeof entry.folderName !== 'string' ||
      typeof entry.snippet !== 'string'
    ) {
      throw new Error('invalid_response');
    }
    const matchDetails = (entry.matchDetails ?? []) as string[];
    const ranges = entry.matchDetailHighlights;
    if (ranges !== undefined && (!Array.isArray(ranges) || ranges.length !== matchDetails.length))
      throw new Error('invalid_response');
    return {
      ...(entry.threadMatchKind === undefined ? {} : { threadMatchKind: entry.threadMatchKind }),
      ...(entry.threadMatchCount === undefined ? {} : { threadMatchCount: entry.threadMatchCount }),
      ...(entry.threadLeadIndex === undefined ? {} : { threadLeadIndex: entry.threadLeadIndex }),
      ...(entry.threadDepth === undefined ? {} : { threadDepth: entry.threadDepth }),
      ...(entry.threadMembers === undefined
        ? {}
        : { threadMembers: decodeHits(entry.threadMembers, Infinity, false) }),
      matchDetails,
      matchDetailHighlights: matchDetails.map((detail, i) => decodeHighlights(ranges?.[i], detail)),
      subjectHighlights: decodeHighlights(entry.subjectHighlights, entry.subject),
      toHighlights: decodeHighlights(entry.toHighlights, entry.toText ?? ''),
      fromHighlights: decodeHighlights(entry.fromHighlights, entry.fromText),
      ...(entry.bodyRegion === 'quote' || entry.bodyRegion === 'signature'
        ? { bodyRegion: entry.bodyRegion }
        : {}),
      snippetHighlights: decodeHighlights(entry.snippetHighlights, entry.snippet),
      isRead: entry.isRead ?? true,
      isFlagged: entry.isFlagged ?? false,
      hasAttachments: entry.hasAttachments ?? null,
      docId: entry.docId,
      subject: entry.subject,
      sentAtMs: entry.sentAtMs,
      ...(Array.isArray(entry.recipientAddresses) &&
      entry.recipientAddresses.every((a) => typeof a === 'string')
        ? { recipientAddresses: entry.recipientAddresses as string[] }
        : {}),
      ...(entry.senderAddresses === undefined
        ? {}
        : { senderAddresses: entry.senderAddresses as string[] }),
      fromText: entry.fromText,
      toText: entry.toText ?? '',
      folderName: entry.folderName,
      snippet: entry.snippet,
    };
  });
}
export function decodeSearchPage(value: unknown, maxHits = 200): SearchPage {
  if (
    !isObject(value) ||
    !Array.isArray(value.hits) ||
    !isCount(value.total) ||
    (value.mailTotal !== undefined &&
      (!isCount(value.mailTotal) || value.mailTotal < value.total)) ||
    (value.snapshotRevision !== undefined && !isCount(value.snapshotRevision)) ||
    !isCount(value.pageIndex) ||
    typeof value.cursor !== 'string' ||
    !(value.nextCursor === null || typeof value.nextCursor === 'string')
  ) {
    throw new Error('invalid_response');
  }
  const hits = decodeHits(value.hits, maxHits);
  const status = decodeIndexStatus(value.status);
  return {
    snapshotRevision: value.snapshotRevision ?? status.revision ?? 0,
    hits,
    total: value.total,
    ...(value.mailTotal === undefined ? {} : { mailTotal: value.mailTotal }),
    nextCursor: value.nextCursor,
    pageIndex: value.pageIndex,
    cursor: value.cursor,
    status,
  };
}

export function decodeOpenResult(value: unknown): OpenResult {
  if (!isObject(value)) throw new Error('invalid_response');
  if (value.kind === 'opened' || value.kind === 'missing') {
    return { kind: value.kind, candidates: [] };
  }
  if (value.kind !== 'ambiguous' || !Array.isArray(value.candidates)) {
    throw new Error('invalid_response');
  }
  const candidates = value.candidates.map((entry: unknown) => {
    if (
      !isObject(entry) ||
      typeof entry.selectionToken !== 'string' ||
      typeof entry.label !== 'string'
    ) {
      throw new Error('invalid_response');
    }
    return { selectionToken: entry.selectionToken, label: entry.label };
  });
  return { kind: 'ambiguous', candidates };
}

export function decodeContactCount(value: unknown): number {
  if (!isObject(value) || !isCount(value.contactCount)) throw new Error('invalid_response');
  return value.contactCount;
}
