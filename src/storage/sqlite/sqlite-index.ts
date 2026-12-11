import { READING_DICTIONARY_VERSION } from '../../search/readings';
import type { Database, SqlValue } from '@sqlite.org/sqlite-wasm';
import {
  contentPayload,
  decodeRow,
  expandedCharacters,
  MAX_BATCH_CHARACTERS,
  wireBytes,
  type SqliteWireRow,
} from './sqlite-payload';
import type {
  DocumentRecord,
  FolderRecord,
  ParsedQuery,
  SearchFilters,
  StoredDocument,
} from '../../domain/models';
import { subjectThreadKey } from '../../search/threads';
import { decodeFolderCounts, type FolderCounts } from '../folder-counts';
import type { SqliteAlias } from './sqlite-client';
import {
  indexTokens,
  sqliteMatchExpression,
  sqliteBodyExpression,
  type SqliteTermGroups,
} from './sqlite-grams';
import {
  dropCountTriggers,
  dropIndexes,
  ensureCountTriggers,
  ensureIndexes,
  initializeSchema,
  rebuildCounts,
} from './sqlite-schema';
export {
  indexTokens,
  sqliteSearchTokens,
  sqliteTermTokens,
  prioritizeSqliteTokens,
} from './sqlite-grams';

export interface SqliteSelection {
  readonly query: ParsedQuery;
  readonly filters: SearchFilters;
  readonly folders: readonly string[];
  readonly terms: readonly string[];
  readonly termGroups?: SqliteTermGroups;
  readonly bodySpellings?: readonly (readonly string[])[];
  readonly ascending: boolean;
}

const metadata = [
  'doc_id',
  'folder_key',
  'thread_key',
  'header_fingerprint',
  'sent_at_ms',
  'is_read',
  'is_flagged',
  'has_attachments',
  'body_state',
  'file_state',
  'recheck_failed',
  'version',
];
const upsertMetadata =
  'INSERT INTO documents(doc_no,' +
  metadata.join(',') +
  ') VALUES(' +
  Array(metadata.length + 1)
    .fill('?')
    .join(',') +
  ') ON CONFLICT(doc_no) DO UPDATE SET ' +
  metadata.map((k) => k + '=excluded.' + k).join(',');
const putGrams = 'INSERT OR REPLACE INTO grams(rowid,tokens) VALUES(?,?)';

export class SqliteIndex {
  private countsCache: FolderCounts[] | null = null;
  private bulk = false;
  private deferredIndexes = false;
  private unsecuredBulk = false;
  private countsDirty = false;
  private hasPendingGrams: boolean | null = null;
  private lastInserted = -1;

  constructor(readonly database: Database) {
    initializeSchema(database);
    this.bulk = this.meta('bulk') === 1;
    this.deferredIndexes = this.bulk && this.meta('deferredIndexes') === 1;
    this.countsDirty = this.deferredIndexes;
    // On reopening a suspended migration secure deletion is already enabled.
  }

  meta(key: string): number {
    return Number(this.database.selectValue('SELECT value FROM meta WHERE key=?', [key]) ?? -1);
  }
  setMeta(key: string, value: number) {
    this.database.exec({ sql: 'INSERT OR REPLACE INTO meta VALUES(?,?)', bind: [key, value] });
  }

  beginBulkLoad(): void {
    if (this.bulk) return;
    const empty = this.database.selectValue('SELECT 1 FROM documents LIMIT 1') === undefined;
    this.database.savepoint(() => {
      if (empty) {
        dropIndexes(this.database);
        dropCountTriggers(this.database);
        this.database.exec(
          "PRAGMA secure_delete=OFF; INSERT INTO grams(grams,rank) VALUES('secure-delete',0)",
        );
      }
      this.database.exec("INSERT INTO grams(grams,rank) VALUES('automerge',0)");
      this.setMeta('bulk', 1);
      this.setMeta('deferredIndexes', Number(empty));
    });
    this.bulk = true;
    this.unsecuredBulk = empty;
    this.deferredIndexes = empty;
    this.lastInserted = -1;
  }
  private secureChanges() {
    this.database.exec(
      "PRAGMA secure_delete=ON; INSERT INTO grams(grams,rank) VALUES('secure-delete',1)",
    );
    this.unsecuredBulk = false;
  }
  endBulkLoad(): void {
    if (!this.bulk) return;
    this.database.savepoint(() => {
      this.secureChanges();
      if (this.deferredIndexes) {
        rebuildCounts(this.database);
        ensureCountTriggers(this.database);
        ensureIndexes(this.database);
      }
      this.database.exec(
        "INSERT INTO grams(grams,rank) VALUES('automerge',4); INSERT INTO grams(grams,rank) VALUES('merge',500)",
      );
      this.setMeta('bulk', 0);
      this.setMeta('deferredIndexes', 0);
    });
    this.bulk = false;
    this.deferredIndexes = false;
    this.countsDirty = false;
    this.countsCache = null;
    this.hasPendingGrams = null;
  }
  reset(epoch: number) {
    this.endBulkLoad();
    this.database.savepoint(() => {
      this.database.exec(
        "DELETE FROM documents; DELETE FROM document_payloads; DELETE FROM pending_grams; DELETE FROM folder_counts; INSERT INTO grams(grams) VALUES('delete-all'); DELETE FROM meta",
      );
      this.setMeta('epoch', epoch);
      this.setMeta('cursor', 0);
      this.setMeta('readingVersion', READING_DICTIONARY_VERSION);
    });
    this.countsCache = null;
    this.hasPendingGrams = null;
  }
  apply(
    rows: readonly { id: number; row?: StoredDocument }[],
    checkpoint?: [string, number],
    deferPending = false,
  ) {
    this.countsCache = null;
    this.countsDirty = this.deferredIndexes;
    this.database.savepoint(() => {
      const put = this.database.prepare(upsertMetadata);
      const putPayload = this.database.prepare(
        'INSERT OR REPLACE INTO document_payloads(doc_no,header_text,payload) VALUES(?,?,?)',
      );
      const erase = this.database.prepare('DELETE FROM documents WHERE doc_no=?');
      const erasePayload = this.database.prepare('DELETE FROM document_payloads WHERE doc_no=?');
      const eraseGrams = this.database.prepare('DELETE FROM grams WHERE rowid=?');
      const stage = this.database.prepare('INSERT OR IGNORE INTO pending_grams VALUES(?)');
      const unstage = this.database.prepare('DELETE FROM pending_grams WHERE doc_no=?');
      const index = this.database.prepare(putGrams);
      try {
        for (const change of rows) {
          const row = change.row;
          if (this.unsecuredBulk && (!row || change.id <= this.lastInserted)) this.secureChanges();
          if (!row) {
            eraseGrams.bind([change.id]).stepReset();
            erasePayload.bind([change.id]).stepReset();
            erase.bind([change.id]).stepReset();
            unstage.bind([change.id]).stepReset();
            continue;
          }
          const doc = row.document;
          if (doc.docNo !== change.id || row.content.docNo !== doc.docNo)
            throw new Error('sqlite_row_id_mismatch');
          this.lastInserted = doc.docNo;
          const payload = contentPayload(row.content);
          const sync = doc.syncState;
          const fileState =
            doc.hasAttachments !== true
              ? null
              : (sync?.extractionVersion ?? 0) < 2 || sync?.bodyState.kind !== 'ready'
                ? 'pending'
                : sync.skippedFiles
                  ? 'partial'
                  : 'checked';
          const recheckFailed =
            row.content.bodyState.kind === 'ready' &&
            ['failed', 'unavailable'].includes(row.content.verificationState?.kind ?? '');
          put
            .bind([
              doc.docNo,
              doc.docId,
              doc.folderKey,
              doc.threadKey ?? subjectThreadKey(doc.subject, doc.docId),
              doc.headerFingerprint,
              doc.sentAtMs,
              Number(doc.isRead),
              Number(doc.isFlagged),
              doc.hasAttachments === null ? null : Number(doc.hasAttachments),
              row.content.bodyState.kind,
              fileState,
              Number(recheckFailed),
              doc.version,
            ])
            .stepReset();
          putPayload.bind([doc.docNo, JSON.stringify(doc), payload]).stepReset();
          if (deferPending && row.content.bodyState.kind === 'pending') {
            stage.bind([doc.docNo]).stepReset();
            this.hasPendingGrams = true;
          } else {
            index.bind([doc.docNo, indexTokens(row)]).stepReset();
            unstage.bind([doc.docNo]).stepReset();
            if (this.hasPendingGrams === true) this.hasPendingGrams = null;
          }
        }
        if (checkpoint) this.setMeta(...checkpoint);
      } finally {
        for (const stmt of [
          put,
          putPayload,
          erase,
          erasePayload,
          eraseGrams,
          stage,
          unstage,
          index,
        ])
          stmt.finalize();
      }
    });
  }
  updateFlags(doc: DocumentRecord): void {
    this.database.savepoint(() => {
      this.database.exec({
        sql: 'UPDATE documents SET is_read=?,is_flagged=?,version=?,thread_key=? WHERE doc_no=? AND doc_id=?',
        bind: [
          Number(doc.isRead),
          Number(doc.isFlagged),
          doc.version,
          doc.threadKey ?? subjectThreadKey(doc.subject, doc.docId),
          doc.docNo,
          doc.docId,
        ],
      });
      if (this.database.changes() !== 1) throw new Error('sqlite_header_missing');
      this.database.exec({
        sql: 'UPDATE document_payloads SET header_text=? WHERE doc_no=?',
        bind: [JSON.stringify(doc), doc.docNo],
      });
    });
  }
  flushPending(limit = 500): number {
    const rows = this.database.selectObjects(
      'SELECT d.header_text,d.payload FROM pending_grams p JOIN document_payloads d USING(doc_no) ORDER BY p.doc_no LIMIT ?',
      [limit],
    );
    if (!rows.length) {
      this.hasPendingGrams = false;
      return 0;
    }
    this.database.savepoint(() => {
      const put = this.database.prepare(putGrams);
      const done = this.database.prepare('DELETE FROM pending_grams WHERE doc_no=?');
      try {
        for (const record of rows) {
          const row = decodeRow(record);
          put.bind([row.document.docNo, indexTokens(row)]).stepReset();
          done.bind([row.document.docNo]).stepReset();
        }
      } finally {
        put.finalize();
        done.finalize();
      }
    });
    this.hasPendingGrams = rows.length < limit ? false : null;
    return rows.length;
  }
  private pendingGramsExist(): boolean {
    if (this.hasPendingGrams === null) {
      this.hasPendingGrams =
        this.database.selectValue('SELECT 1 FROM pending_grams LIMIT 1') !== undefined;
    }
    return this.hasPendingGrams;
  }
  folders(rows: readonly FolderRecord[]) {
    this.database.savepoint(() => {
      this.database.exec('DELETE FROM folders');
      for (const f of rows)
        this.database.exec({
          sql: 'INSERT INTO folders VALUES(?,?,?,?,?,?,?)',
          bind: [
            f.folderKey,
            f.accountId ?? '',
            f.accountName,
            f.path ?? '',
            f.name,
            Number(f.isSelected),
            JSON.stringify(f.specialUse ?? []),
          ],
        });
    });
  }
  readScope(): FolderRecord[] {
    return this.database.selectObjects('SELECT * FROM folders').map((row) => ({
      folderKey: String(row.folder_key),
      accountId: String(row.account_id),
      accountName: String(row.account_name),
      path: String(row.path),
      name: String(row.name),
      isSelected: Boolean(row.is_selected),
      specialUse: JSON.parse(String(row.special_use)) as string[],
    }));
  }
  aliases(rows: readonly SqliteAlias[]) {
    this.database.savepoint(() => {
      this.database.exec('DELETE FROM custom_aliases');
      for (const row of rows)
        this.database.exec({
          sql: 'INSERT OR IGNORE INTO custom_aliases(kind,target,alias_reading) VALUES(?,?,?)',
          bind: [row.kind, row.target, row.reading],
        });
    });
  }
  readAliases(): SqliteAlias[] {
    return this.database
      .selectObjects('SELECT kind,target,alias_reading FROM custom_aliases ORDER BY id')
      .map((row) => ({
        kind: String(row.kind),
        target: String(row.target),
        reading: String(row.alias_reading),
      }));
  }
  counts(): FolderCounts[] {
    if (this.countsCache) return this.countsCache;
    if (this.countsDirty) {
      this.database.savepoint(() => rebuildCounts(this.database));
      this.countsDirty = false;
    }
    this.countsCache = this.database
      .selectObjects('SELECT * FROM folder_counts ORDER BY folderKey')
      .map((row) =>
        decodeFolderCounts({
          ...row,
          fileCoverage: {
            checked: row.checkedFiles,
            pending: row.pendingFiles,
            partial: row.partialFiles,
          },
        }),
      );
    return this.countsCache;
  }
  candidates(selection: SqliteSelection): number[] {
    return this.selectCandidates(selection).ids;
  }

  selectCandidates(selection: SqliteSelection): { ids: number[]; bodyIds?: number[] } {
    const { query, filters, folders, terms, ascending } = selection;
    if (!folders.length) return { ids: [] };
    const predicates: string[] = [],
      bind: SqlValue[] = [];
    // 全選択時も、対象から外れた直後で削除待ちのフォルダーがDBに残り得る。
    if (folders.length === 1) {
      predicates.push('folder_key=?');
      bind.push(folders[0] ?? '');
    } else {
      predicates.push('folder_key IN (SELECT value FROM json_each(?))');
      bind.push(JSON.stringify(folders));
    }
    for (const [column, value] of [
      ['is_read', filters.isRead],
      ['is_flagged', filters.isFlagged],
      ['has_attachments', filters.hasAttachments],
    ] as const) {
      if (value !== null) {
        predicates.push(column + '=?');
        bind.push(Number(value));
      }
    }
    for (const [op, value] of [
      ['>=', query.fromInclusiveMs],
      ['<', query.toExclusiveMs],
      ['>=', filters.fromInclusiveMs],
      ['<', filters.toExclusiveMs],
    ] as const) {
      if (value !== null) {
        predicates.push('sent_at_ms ' + op + '?');
        bind.push(value);
      }
    }
    // 日時不明は両方向とも末尾に置く。日時が判明している同時刻のメールは、新しい順と逆の順序にする。
    const order = ascending
      ? 'sent_at_ms IS NULL, sent_at_ms ASC, CASE WHEN sent_at_ms IS NULL THEN doc_no ELSE -doc_no END ASC'
      : 'sent_at_ms DESC,doc_no ASC';
    const base = 'SELECT doc_no FROM documents';
    const where = (parts: string[]) => (parts.length ? ' WHERE ' + parts.join(' AND ') : '');
    // A pending header with no up-to-date grams is always a candidate.
    const hits = this.pendingGramsExist()
      ? 'SELECT rowid FROM grams WHERE grams MATCH ? UNION ALL SELECT doc_no FROM pending_grams'
      : 'SELECT rowid FROM grams WHERE grams MATCH ?';
    const match = sqliteMatchExpression(terms, selection.termGroups);
    // スターが少なければ先に絞る方が安い。1025件目があれば通常のFTS経路を使う。
    const bodyMatch = sqliteBodyExpression(selection.bodySpellings ?? []);
    if (filters.isFlagged === true && match && !bodyMatch) {
      const flagged = this.database
        .selectValues(base + where(predicates) + ' ORDER BY ' + order + ' LIMIT 1025', bind)
        .map(Number);
      if (flagged.length <= 1024) {
        if (!flagged.length) return { ids: [] };
        const grams = this.database.selectValues(hits + ' LIMIT ?', [match, flagged.length + 1]);
        if (grams.length > flagged.length) return { ids: flagged };
        const numbers = new Set(grams.map(Number));
        return { ids: flagged.filter((id) => numbers.has(id)) };
      }
    }
    if (match) {
      predicates.push('doc_no IN (' + hits + ')');
      bind.push(match);
    }
    const suffix = where(predicates) + ' ORDER BY ' + order;
    if (!bodyMatch) return { ids: this.database.selectValues(base + suffix, bind).map(Number) };
    // Evaluate both sets on the same scoped snapshot. Only document numbers
    // participate in the sort and the MATCH subquery is independent of the row.
    const ids: number[] = [],
      bodyIds: number[] = [];
    const stmt = this.database.prepare(
      'SELECT doc_no,doc_no IN (' + hits + ') FROM documents' + suffix,
    );
    try {
      stmt.bind([bodyMatch, ...bind]);
      while (stmt.step()) {
        const id = Number(stmt.get(0));
        ids.push(id);
        if (stmt.get(1)) bodyIds.push(id);
      }
    } finally {
      stmt.finalize();
    }
    return { ids, bodyIds };
  }
  headerRows(after: number, limit: number, folderKey?: string): DocumentRecord[] {
    const query = folderKey === undefined ? 'p.doc_no>?' : 'p.doc_no>? AND d.folder_key=?';
    const join = folderKey === undefined ? '' : ' JOIN documents d USING(doc_no)';
    return this.database
      .selectValues(
        'SELECT header_text FROM document_payloads p' +
          join +
          ' WHERE ' +
          query +
          ' ORDER BY p.doc_no LIMIT ?',
        folderKey === undefined ? [after, limit] : [after, folderKey, limit],
      )
      .map((row) => JSON.parse(String(row)) as DocumentRecord);
  }
  documentRows(after: number, limit: number): StoredDocument[] {
    return this.database
      .selectObjects(
        'SELECT header_text,payload FROM document_payloads WHERE doc_no>? ORDER BY doc_no LIMIT ?',
        [after, limit],
      )
      .map(decodeRow);
  }
  headersByDocIds(ids: readonly string[]): DocumentRecord[] {
    return this.database
      .selectValues(
        'SELECT p.header_text FROM json_each(?) l JOIN documents d ON d.doc_id=l.value JOIN document_payloads p USING(doc_no) ORDER BY l.key',
        [JSON.stringify(ids)],
      )
      .map((row) => JSON.parse(String(row)) as DocumentRecord);
  }
  rowsByDocIds(
    ids: readonly string[],
    selectedOnly = false,
    allowPartial = false,
  ): StoredDocument[] {
    const scope = selectedOnly
      ? ' JOIN folders f ON f.folder_key=d.folder_key AND f.is_selected=1'
      : '';
    if (!allowPartial)
      return this.database
        .selectObjects(
          'SELECT p.header_text,p.payload FROM json_each(?) l JOIN documents d ON d.doc_id=l.value JOIN document_payloads p USING(doc_no)' +
            scope +
            ' ORDER BY l.key',
          [JSON.stringify(ids)],
        )
        .map(decodeRow);
    // Page rendering can consume a prefix. Point lookups avoid sorting or
    // inflating every requested payload before reaching the text budget.
    const statement = this.database.prepare(
      'SELECT p.header_text,p.payload FROM documents d JOIN document_payloads p USING(doc_no)' +
        scope +
        ' WHERE d.doc_id=?',
    );
    const rows: StoredDocument[] = [];
    let characters = 0;
    try {
      for (const id of ids) {
        if (!statement.bind([id]).step()) break;
        const record = { header_text: statement.get(0), payload: statement.get(1) };
        const row = decodeRow(record);
        rows.push(row);
        characters += expandedCharacters(row, record);
        if (characters >= MAX_BATCH_CHARACTERS) break;
        statement.reset();
      }
    } finally {
      statement.finalize();
    }
    return rows;
  }
  wireRows(ids: readonly number[], maxBytes = Infinity, selectedOnly = false): SqliteWireRow[] {
    const first = ids[0];
    if (first === undefined) return [];
    const records = new Map<number, SqliteWireRow>();
    let bytes = 0;
    // Drive indexed lookups from the supplied IDs. Sorting full payloads in
    // SQLite would copy every body before the byte limit could stop the scan.
    const statement = this.database.prepare(
      'SELECT p.doc_no,p.header_text,p.payload' +
        (selectedOnly ? ',d.body_state' : '') +
        ' FROM json_each(?) l CROSS JOIN document_payloads p ON p.doc_no=l.value' +
        (selectedOnly
          ? ' JOIN documents d ON d.doc_no=p.doc_no JOIN folders f ON f.folder_key=d.folder_key AND f.is_selected=1'
          : ''),
    );
    try {
      statement.bind([JSON.stringify(ids)]);
      while (statement.step()) {
        const record = {
          doc_no: statement.get(0),
          header_text: statement.get(1),
          payload: statement.get(2),
          ...(selectedOnly ? { body_state: statement.get(3) } : {}),
        };
        records.set(Number(record.doc_no), record);
        bytes += wireBytes(record);
        if (bytes >= maxBytes) break;
      }
    } finally {
      statement.finalize();
    }
    // Reestablish the caller's order independently of SQLite's result order.
    return ids.flatMap((id) => {
      const record = records.get(id);
      return record ? [record] : [];
    });
  }
  headerWireRows(
    ids: readonly number[],
    maxBytes = Infinity,
    selectedOnly = false,
  ): SqliteWireRow[] {
    const first = ids[0];
    if (first === undefined) return [];
    const records = new Map<number, SqliteWireRow>();
    let bytes = 0;
    const statement = this.database.prepare(
      'SELECT p.doc_no,p.header_text' +
        ' FROM json_each(?) l CROSS JOIN document_payloads p ON p.doc_no=l.value' +
        (selectedOnly
          ? ' JOIN documents d ON d.doc_no=p.doc_no JOIN folders f ON f.folder_key=d.folder_key AND f.is_selected=1'
          : ''),
    );
    try {
      statement.bind([JSON.stringify(ids)]);
      while (statement.step()) {
        const record: SqliteWireRow = {
          doc_no: statement.get(0),
          header_text: statement.get(1),
        };
        records.set(Number(record.doc_no), record);
        bytes += wireBytes(record);
        if (bytes >= maxBytes) break;
      }
    } finally {
      statement.finalize();
    }
    return ids.flatMap((id) => {
      const record = records.get(id);
      return record ? [record] : [];
    });
  }
  rows(ids: readonly number[]): StoredDocument[] {
    return this.wireRows(ids).map(decodeRow);
  }
}
