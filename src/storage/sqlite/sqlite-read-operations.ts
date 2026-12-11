import { sqliteMatchExpression } from './sqlite-grams';
import { limitStoredContent } from '../content-level';
import { contentPayload, decodeRow } from './sqlite-payload';
import type { SqliteRequest } from './sqlite-client';
import type { IndexMeta } from '../../domain/models';
import type { SqliteIndex } from './sqlite-index';
import { threadContextHeaders, validThreadContextRequest } from './sqlite-thread-context';
import type { ThreadContextSeed } from '../../search/threads';
import type { SqlitePrimary } from './sqlite-primary';

export type PrimaryReadRequest =
  | { op: 'primaryRead'; action: 'meta' | 'scope' | 'aliases' | 'jobs' | 'status' | 'counts' }
  | {
      op: 'primaryRead';
      action: 'headers' | 'documents';
      after: number;
      limit: number;
      folderKey?: string;
    }
  | {
      op: 'primaryRead';
      action: 'threadContext';
      seeds: readonly ThreadContextSeed[];
      folderKeys: readonly string[];
      generation: number;
      revision: number;
    }
  | { op: 'primaryRead'; action: 'byIds'; ids: readonly string[]; allowPartial?: boolean }
  | { op: 'primaryRead'; action: 'hasFingerprint'; folderKey: string; fingerprint: string };

function scopeFor(primary: SqlitePrimary, writable: boolean) {
  const scope = primary.readScope();
  return writable ? scope : scope.filter((folder) => folder.isSelected);
}

function countsFor(store: SqliteIndex, primary: SqlitePrimary, writable: boolean) {
  if (writable) return store.counts();
  const selected = new Set(scopeFor(primary, false).map((folder) => folder.folderKey));
  return store.counts().filter((row) => selected.has(row.folderKey));
}

function metaFor(primary: SqlitePrimary, writable: boolean): IndexMeta {
  const meta = primary.readMeta();
  if (writable) return meta;
  const { revalidationFolderCursor, ...rest } = meta;
  void revalidationFolderCursor;
  return {
    ...rest,
    ...(meta.failedFolders?.length
      ? {
          failedFolders: meta.failedFolders.filter((f) =>
            scopeFor(primary, false).some((selected) => selected.folderKey === f.folderKey),
          ),
        }
      : {}),
    postingsBuildCursor: null,
    ...(meta.postingsBuild ? { postingsBuild: { ...meta.postingsBuild, cursor: null } } : {}),
  };
}

function statusJobs(store: SqliteIndex) {
  // Resolve older jobs without a folder key here so no job needs to expose a document ID.
  return store.database.selectObjects(
    `SELECT 'retry_wait' AS state, f.folder_key AS folderKey,
            json_extract(j.value,'$.nextRunAtMs') AS nextRunAtMs
     FROM primary_jobs j
     LEFT JOIN documents d ON d.doc_id=j.doc_id
     JOIN folders f ON f.folder_key=coalesce(json_extract(j.value,'$.folderKey'),d.folder_key)
     WHERE f.is_selected=1 AND json_extract(j.value,'$.state')='retry_wait'
       AND json_extract(j.value,'$.nextRunAtMs')>?`,
    [Date.now()],
  );
}

export function handlePrimaryRead(
  store: SqliteIndex,
  primary: SqlitePrimary,
  request: PrimaryReadRequest,
  writable: boolean,
) {
  switch (request.action) {
    case 'status':
      return {
        storageBackend: 'sqlite',
        pendingClearBackends: [],
        meta: metaFor(primary, writable),
        scope: scopeFor(primary, writable),
        snapshot: { counts: countsFor(store, primary, writable), sqlite: true },
        jobs: writable ? primary.readJobs() : statusJobs(store),
      };
    case 'counts':
      return countsFor(store, primary, writable);
    case 'meta':
      return metaFor(primary, writable);
    case 'scope':
      return scopeFor(primary, writable);
    case 'aliases':
      return primary.readAliases();
    case 'jobs':
      return writable ? primary.readJobs() : null;
    case 'threadContext': {
      const snapshot = primary.readMeta();
      if (
        request.generation !== snapshot.generation ||
        !Number.isSafeInteger(request.revision) ||
        !validThreadContextRequest(request.seeds, request.folderKeys)
      )
        return null;
      // Indexing can advance during a valid search. Keep the matches already found
      // and omit optional context from a different revision.
      if (request.revision !== snapshot.revision) return [];
      return threadContextHeaders(
        store.database,
        request.seeds,
        request.folderKeys,
        snapshot.contentLevel,
      );
    }
    case 'byIds': {
      if (
        !Array.isArray(request.ids) ||
        (!writable &&
          (request.ids.length > 200 ||
            new Set(request.ids).size !== request.ids.length ||
            !request.ids.every(
              (id) => typeof id === 'string' && id.length > 0 && id.length <= 1024,
            )))
      )
        return null;
      const rows = store.rowsByDocIds(request.ids, !writable, request.allowPartial === true);
      if (writable) return rows;
      const level = primary.readMeta().contentLevel;
      return rows.map((row) => limitStoredContent(row, level));
    }
    case 'hasFingerprint':
      return writable
        ? Boolean(
            store.database.selectValue(
              'SELECT 1 FROM documents WHERE folder_key=? AND header_fingerprint=? LIMIT 1',
              [request.folderKey, request.fingerprint],
            ),
          )
        : null;
    case 'headers':
      return writable ? store.headerRows(request.after, request.limit, request.folderKey) : null;
    case 'documents':
      return writable ? store.documentRows(request.after, request.limit) : null;
  }
  return null;
}

type QueryRequest = Exclude<SqliteRequest, PrimaryReadRequest | { op: 'primaryWrite' }>;

export function handleSqliteQuery(
  store: SqliteIndex,
  primary: SqlitePrimary,
  request: QueryRequest,
  writable: boolean,
) {
  const snapshot = primary.readMeta();
  if (request.op === 'fetch') {
    if (
      request.epoch !== snapshot.generation ||
      request.seq !== snapshot.revision ||
      !Array.isArray(request.ids) ||
      request.ids.length > 500 ||
      !request.ids.every((id) => Number.isSafeInteger(id) && id > 0) ||
      new Set(request.ids).size !== request.ids.length
    )
      return null;
    if (request.headerOnly === true) {
      return store.headerWireRows(request.ids, 1024 * 1024, !writable);
    }
    const rows = store.wireRows(request.ids, 1024 * 1024, !writable);
    if (writable) return rows;
    const full = !snapshot.contentLevel || snapshot.contentLevel === 'files';
    return rows.map((wire) => {
      if (full && wire.body_state !== 'encrypted') return wire;
      const row = decodeRow(wire);
      const limited = limitStoredContent(row, snapshot.contentLevel);
      return limited === row
        ? wire
        : {
            doc_no: row.document.docNo,
            header_text: JSON.stringify(limited.document),
            payload: contentPayload(limited.content),
          };
    });
  }
  if (request.revision !== snapshot.revision) return null;
  if (request.op === 'counts') return { counts: countsFor(store, primary, writable) };
  if (request.op !== 'select') return null;
  const selection = request.selection;
  if (
    !Array.isArray(selection?.folders) ||
    selection.folders.length > 10000 ||
    !selection.folders.every((key) => typeof key === 'string') ||
    typeof selection.ascending !== 'boolean' ||
    !selection.query ||
    !selection.filters
  )
    return null;
  const { query, filters } = selection;
  if (
    ![
      query.fromInclusiveMs,
      query.toExclusiveMs,
      filters.fromInclusiveMs,
      filters.toExclusiveMs,
    ].every((v) => v === null || Number.isSafeInteger(v)) ||
    ![filters.isRead, filters.isFlagged, filters.hasAttachments].every(
      (v) => v === null || typeof v === 'boolean',
    )
  )
    return null;
  // Intersect against the stored scope before calling SQL, including when the scope is empty.
  const allSelected = scopeFor(primary, false).map((f) => f.folderKey);
  const requested = new Set(selection.folders);
  const folders = allSelected.filter((key) => requested.has(key));
  // 再構築の一時停止中にも旧 FTS が一致文書を落とさないよう、範囲内の候補を本文で照合する。
  const rebuilding = store.meta('rebuildCursor') >= 0;
  if (rebuilding) sqliteMatchExpression(selection.terms, selection.termGroups);
  return {
    epoch: snapshot.generation,
    seq: snapshot.revision,
    ...store.selectCandidates(
      rebuilding
        ? { ...selection, folders, terms: [], termGroups: [], bodySpellings: [] }
        : { ...selection, folders },
    ),
  };
}
