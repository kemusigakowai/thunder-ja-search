import type { prepareHeaderMatches } from '../search/header-matches';
import { readStructuredQuery } from '../search/structured-query';
import type { CustomAlias } from '../search/custom-alias';
import { isSearchMode, isPageSize, isTargetField } from '../domain/models';
import { SEARCH_PAGE_SIZE } from '../domain/limits.js';
import type { ThreadContextSeed } from '../search/threads';
import type {
  ContactRecord,
  DocumentRecord,
  FolderRecord,
  IndexMeta,
  IndexStatus,
  ParsedQuery,
  SearchFilters,
  SearchHit,
  SearchMode,
  SortOrder,
  SearchPayload,
  StoredDocument,
} from '../domain/models.js';

export interface SearchWorkerReader {
  readMeta(): Promise<IndexMeta>;
  getThreadContext?(
    seeds: readonly ThreadContextSeed[],
    folderKeys: readonly string[],
    snapshot: IndexMeta,
  ): Promise<readonly DocumentRecord[]>;
  // With allowPartial, the reader may stop after an ordered prefix.
  getDocuments?(
    docIds: readonly string[],
    allowPartial?: boolean,
  ): Promise<readonly StoredDocument[]>;
  iterateRanked(
    query: ParsedQuery,
    mode: SearchMode,
    filters: SearchFilters,
    selected: ReadonlySet<string>,
    contacts: readonly ContactRecord[],
    meta: IndexMeta,
    cancelled: () => boolean,
    order?: SortOrder,
    romaji?: boolean,
    fullQuery?: ParsedQuery,
  ): AsyncGenerator<readonly StoredDocument[]>;
  readScope(): Promise<readonly FolderRecord[]>;
  readAliases?(): Promise<readonly CustomAlias[]>;
  readContacts(): Promise<readonly ContactRecord[]>;
  status(folderKeys?: readonly string[], includeFiles?: boolean): Promise<IndexStatus>;
}

export interface WorkerSearchReply {
  readonly version: 1;
  readonly requestId: string;
  readonly type:
    | 'search.validated'
    | 'search.document'
    | 'search.preview'
    | 'search.page'
    | 'search.failed'
    | 'search.stale'
    | 'search.cancelled'
    | 'search.progress'
    | 'diagnostics.snapshot';
  readonly payload: unknown;
}

export type WorkerRequest =
  | { readonly type: 'search.start'; readonly requestId: string; readonly payload: SearchPayload }
  | { readonly type: 'search.next'; readonly requestId: string; readonly cursor: string }
  | {
      readonly type: 'search.goto';
      readonly requestId: string;
      readonly cursor: string;
      readonly pageIndex: number;
      readonly includeSnippets?: boolean;
      readonly sortOrder?: SortOrder;
    }
  | { readonly type: 'search.cancel'; readonly requestId: string };

export interface ResultRef {
  readonly score?: number;
  readonly threadKey?: string;
  readonly headerId?: string;
  readonly inReplyTo?: string | null;
  readonly references?: readonly string[];
  readonly members?: readonly ResultRef[];
  readonly docId: string;
  readonly docNo: number;
  readonly version: number;
  readonly sentAtMs: number | null;
  readonly hit: SearchHit | null;
}

export interface SearchContext {
  readonly headers: ReturnType<typeof prepareHeaderMatches>;
  readonly aliases: readonly CustomAlias[];
  readonly requestId: string;
  readonly payload: SearchPayload;
  readonly query: ParsedQuery;
  readonly contacts: readonly ContactRecord[];
  readonly usesContacts: boolean;
  readonly snapshot: IndexMeta;
  readonly pageIndex: number;
  readonly total: number | null;
  readonly mailTotal?: number;
  readonly expiresAtMs: number;
  readonly resultCache: readonly ResultRef[] | null;
  readonly cacheOverflow: boolean;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === 'boolean';
}

function isNullableTimestamp(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}

export function decodeFilters(value: unknown): SearchFilters | null {
  if (!isObject(value)) return null;
  const {
    folderKeys,
    fromInclusiveMs,
    toExclusiveMs,
    isRead,
    isFlagged,
    hasAttachments,
    targetFields,
  } = value;
  if (
    targetFields !== undefined &&
    (!Array.isArray(targetFields) ||
      targetFields.length < 1 ||
      targetFields.length > 6 ||
      !targetFields.every(isTargetField))
  )
    return null;
  if (
    (value.excludeQuotes !== undefined && typeof value.excludeQuotes !== 'boolean') ||
    (value.excludeSignatures !== undefined && typeof value.excludeSignatures !== 'boolean') ||
    !Array.isArray(folderKeys) ||
    folderKeys.length > 10000 ||
    !folderKeys.every((key) => typeof key === 'string') ||
    !isNullableTimestamp(fromInclusiveMs) ||
    !isNullableTimestamp(toExclusiveMs) ||
    !isNullableBoolean(isRead) ||
    !isNullableBoolean(isFlagged) ||
    !isNullableBoolean(hasAttachments)
  )
    return null;
  return {
    folderKeys,
    fromInclusiveMs,
    toExclusiveMs,
    isRead,
    isFlagged,
    hasAttachments,
    ...(value.excludeQuotes === true ? { excludeQuotes: true } : {}),
    ...(value.excludeSignatures === true ? { excludeSignatures: true } : {}),
    ...(targetFields === undefined ? {} : { targetFields: [...new Set(targetFields)] }),
  };
}

export function decodeRequest(value: unknown): WorkerRequest | null {
  if (
    !isObject(value) ||
    value.version !== 1 ||
    typeof value.requestId !== 'string' ||
    value.requestId.length === 0 ||
    value.requestId.length > 200
  )
    return null;
  const requestId = value.requestId;
  if (value.type === 'search.cancel') return { type: value.type, requestId };
  if (!isObject(value.payload)) return null;
  if (value.type === 'search.next')
    return typeof value.payload.cursor === 'string'
      ? { type: value.type, requestId, cursor: value.payload.cursor }
      : null;
  if (value.type === 'search.goto') {
    const { cursor, pageIndex, sortOrder, includeSnippets } = value.payload;
    if (
      typeof cursor !== 'string' ||
      typeof pageIndex !== 'number' ||
      !Number.isSafeInteger(pageIndex) ||
      pageIndex < 0 ||
      (includeSnippets !== undefined && typeof includeSnippets !== 'boolean') ||
      (sortOrder !== undefined &&
        sortOrder !== 'desc' &&
        sortOrder !== 'asc' &&
        sortOrder !== 'relevance')
    )
      return null;
    return {
      type: value.type,
      requestId,
      cursor,
      pageIndex,
      ...(includeSnippets === undefined ? {} : { includeSnippets }),
      ...(sortOrder ? { sortOrder } : {}),
    };
  }
  if (value.type !== 'search.start') return null;
  const { text, mode, useContacts, pageSize, sortOrder, romaji, includeSnippets } = value.payload;
  const filters = decodeFilters(value.payload.filters);
  const structured = readStructuredQuery(value.payload.structuredQuery);
  if (
    typeof text !== 'string' ||
    (value.payload.groupThreads !== undefined && typeof value.payload.groupThreads !== 'boolean') ||
    (pageSize !== undefined && !isPageSize(pageSize)) ||
    (sortOrder !== undefined &&
      sortOrder !== 'asc' &&
      sortOrder !== 'desc' &&
      sortOrder !== 'relevance') ||
    (value.payload.structuredQuery !== undefined && !structured) ||
    !isSearchMode(mode) ||
    typeof useContacts !== 'boolean' ||
    (includeSnippets !== undefined && typeof includeSnippets !== 'boolean') ||
    (romaji !== undefined && typeof romaji !== 'boolean') ||
    filters === null
  )
    return null;
  return {
    type: value.type,
    requestId,
    payload: {
      text,
      mode,
      filters,
      useContacts,
      ...(romaji ? { romaji } : {}),
      sortOrder: sortOrder ?? 'desc',
      pageSize: pageSize ?? SEARCH_PAGE_SIZE,
      ...(structured ? { structuredQuery: structured } : {}),
      groupThreads: value.payload.groupThreads === true,
      preview: value.payload.preview === true,
      includeSnippets: includeSnippets !== false,
    },
  };
}

export function sameSnapshot(a: IndexMeta, b: IndexMeta, usesContacts: boolean): boolean {
  return (
    (a.aliasesRevision ?? 0) === (b.aliasesRevision ?? 0) &&
    (!usesContacts || (a.contactsRevision ?? 0) === (b.contactsRevision ?? 0)) &&
    a.contentLevel === b.contentLevel &&
    a.scopeRevision === b.scopeRevision &&
    a.generation === b.generation &&
    a.indexStrategy === b.indexStrategy &&
    a.postingsNormalizationVersion === b.postingsNormalizationVersion &&
    a.postingsGeneration === b.postingsGeneration
  );
}

export function refSize(ref: ResultRef): number {
  return (
    64 +
    ref.docId.length * 2 +
    2 *
      ((ref.threadKey?.length ?? 0) +
        (ref.headerId?.length ?? 0) +
        (ref.inReplyTo?.length ?? 0) +
        (ref.references?.reduce((n, id) => n + id.length + 4, 0) ?? 0)) +
    (ref.hit === null
      ? 0
      : 256 +
        2 *
          (ref.hit.docId.length +
            ref.hit.subject.length +
            ref.hit.fromText.length +
            (ref.hit.toText?.length ?? 0) +
            ref.hit.snippet.length +
            ref.hit.folderName.length) +
        32 *
          ((ref.hit.subjectHighlights?.length ?? 0) +
            (ref.hit.fromHighlights?.length ?? 0) +
            (ref.hit.toHighlights?.length ?? 0) +
            (ref.hit.snippetHighlights?.length ?? 0)) +
        256 * (ref.hit.matchDetails?.length ?? 0))
  );
}
