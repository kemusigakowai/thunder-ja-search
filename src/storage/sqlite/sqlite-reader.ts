import type { SearchWorkerReader } from '../../workers/search-worker-host';
import { performanceRecorder } from '../../diagnostics/performance-recorder';
import { IndexedDbIndexReader } from '../legacy-idb/indexed-db-index-reader';
import { selectSqlite, fetchSqliteRecords, sqliteCounts, callSqlite } from './sqlite-client';
import {
  decodeHeaderOnlyRow,
  decodeRow,
  expandedCharacters,
  MAX_BATCH_CHARACTERS,
  wireBytes,
  type SqliteWireRow,
} from './sqlite-payload';
import { prepareSqliteSeed } from './sqlite-grams';
import { matchHeaderFilters, termSearchesField } from '../../search/document-matcher';
import type {
  StoredDocument,
  IndexMeta,
  DocumentRecord,
  FolderRecord,
  IndexJob,
} from '../../domain/models';
import type { CustomAlias } from '../../search/custom-alias';
import type { FolderCounts } from '../folder-counts';
import { requestValue } from '../index-database';
import type { ThreadContextSeed } from '../../search/threads';
import type { PrimaryReadRequest } from './sqlite-read-operations';

export class SqliteSearchReader extends IndexedDbIndexReader {
  private cacheGeneration = -1;
  private cacheRevision = -1;
  private cacheBytes = 0;
  private readonly cachedRows = new Map<number, SqliteWireRow>();

  private useSnapshot(epoch: number, revision: number) {
    if (this.cacheGeneration === epoch && this.cacheRevision === revision) return;
    this.cachedRows.clear();
    this.cacheBytes = 0;
    this.cacheGeneration = epoch;
    this.cacheRevision = revision;
  }

  private rememberRow(id: number, row: SqliteWireRow) {
    const size = wireBytes(row);
    // Store compressed records only. Very large messages bypass the shared cache.
    if (size > 1024 * 1024 || this.cachedRows.has(id)) return;
    while (this.cacheBytes + size > 8 * 1024 * 1024) {
      const oldest = this.cachedRows.entries().next().value;
      if (!oldest) break;
      this.cacheBytes -= wireBytes(oldest[1]);
      this.cachedRows.delete(oldest[0]);
    }
    this.cachedRows.set(id, row);
    this.cacheBytes += size;
  }

  private async readCandidates(
    epoch: number,
    revision: number,
    ids: number[],
    needsBody: (id: number) => boolean,
  ) {
    const available = new Map<number, SqliteWireRow>();
    const missingBodies: number[] = [],
      missingHeaders: number[] = [];
    const current = () => this.cacheGeneration === epoch && this.cacheRevision === revision;
    const sameSnapshot = current();
    for (const id of ids) {
      const cached = sameSnapshot && this.cachedRows.get(id);
      if (cached) available.set(id, cached);
      else (needsBody(id) ? missingBodies : missingHeaders).push(id);
    }
    for (const [missing, headerOnly] of [
      [missingBodies, false],
      [missingHeaders, true],
    ] as const) {
      if (!missing.length) continue;
      const records = await fetchSqliteRecords(epoch, revision, missing, headerOnly);
      if (!records) return null;
      for (const record of records) {
        const id = Number(record.doc_no);
        if (!headerOnly && current()) this.rememberRow(id, record);
        available.set(id, record);
      }
    }
    const rows: StoredDocument[] = [];
    let characters = 0;
    for (const id of ids) {
      const record = available.get(id);
      if (!record) break;
      const row =
        !needsBody(id) || record.payload === undefined
          ? decodeHeaderOnlyRow(record, epoch)
          : decodeRow(record);
      rows.push(row);
      // The wire limit counts compressed bytes. Yield large expanded bodies
      // before decoding another one; iterateRanked resumes at rows.length.
      characters += expandedCharacters(row, record);
      if (characters >= MAX_BATCH_CHARACTERS) break;
    }
    return rows.length ? rows : null;
  }

  private async requireFallback() {
    const store = this.db.transaction('meta').objectStore('meta');
    const [primary, incompatible] = await Promise.all([
      requestValue(store.get('sqlitePrimary')),
      requestValue(store.get('sqliteIncompatible')),
    ]);
    if (primary || incompatible) throw new Error('stale_snapshot');
  }
  private async primaryRead<T>(
    request: PrimaryReadRequest,
    fallback: () => Promise<T>,
  ): Promise<T> {
    const value = await callSqlite<T>(request);
    if (value !== null) return value;
    await this.requireFallback();
    return fallback();
  }
  override readMeta() {
    return this.primaryRead<IndexMeta>({ op: 'primaryRead', action: 'meta' }, () =>
      super.readMeta(),
    );
  }
  override readScope() {
    return this.primaryRead<readonly FolderRecord[]>({ op: 'primaryRead', action: 'scope' }, () =>
      super.readScope(),
    );
  }
  override readAliases() {
    return this.primaryRead<CustomAlias[]>({ op: 'primaryRead', action: 'aliases' }, () =>
      super.readAliases(),
    );
  }
  override readJobs() {
    return this.primaryRead<readonly IndexJob[]>({ op: 'primaryRead', action: 'jobs' }, () =>
      super.readJobs(),
    );
  }
  override getDocuments(ids: readonly string[], allowPartial = false) {
    return this.primaryRead<readonly StoredDocument[]>(
      { op: 'primaryRead', action: 'byIds', ids, ...(allowPartial ? { allowPartial: true } : {}) },
      () => super.getDocuments(ids, allowPartial),
    );
  }
  async getThreadContext(
    seeds: readonly ThreadContextSeed[],
    folderKeys: readonly string[],
    snapshot: IndexMeta,
  ): Promise<readonly DocumentRecord[]> {
    const headers = new Map<number, DocumentRecord>();
    for (let i = 0; i < seeds.length; i += 200) {
      const batch = await this.primaryRead<readonly DocumentRecord[]>(
        {
          op: 'primaryRead',
          action: 'threadContext',
          seeds: seeds.slice(i, i + 200),
          folderKeys,
          generation: snapshot.generation,
          revision: snapshot.revision,
        },
        async () => [],
      );
      for (const header of batch) headers.set(header.docNo, header);
    }
    return [...headers.values()];
  }
  override async getDocument(id: string) {
    return (await this.getDocuments([id]))[0];
  }
  override hasHeaderFingerprint(folderKey: string, fingerprint: string, sentAtMs: number | null) {
    return this.primaryRead<boolean>(
      { op: 'primaryRead', action: 'hasFingerprint', folderKey, fingerprint },
      () => super.hasHeaderFingerprint(folderKey, fingerprint, sentAtMs),
    );
  }

  override async *iterateHeaders(
    folderKey?: string,
    batchSize = 100,
  ): AsyncGenerator<readonly DocumentRecord[]> {
    let after = 0;
    while (true) {
      const rows = await callSqlite<DocumentRecord[]>({
        op: 'primaryRead',
        action: 'headers',
        after,
        limit: batchSize,
        ...(folderKey === undefined ? {} : { folderKey }),
      });
      if (!rows) {
        await this.requireFallback();
        yield* super.iterateHeaders(folderKey, batchSize);
        return;
      }
      const last = rows.at(-1);
      if (!last) return;
      after = last.docNo;
      yield rows;
    }
  }
  override async *iterateDocuments(): AsyncGenerator<readonly StoredDocument[]> {
    let after = 0;
    while (true) {
      const rows = await callSqlite<StoredDocument[]>({
        op: 'primaryRead',
        action: 'documents',
        after,
        limit: 100,
      });
      if (!rows) {
        await this.requireFallback();
        yield* super.iterateDocuments();
        return;
      }
      const last = rows.at(-1);
      if (!last) return;
      after = last.document.docNo;
      yield rows;
    }
  }
  override async *iterateSearchDocuments(
    ...args: Parameters<IndexedDbIndexReader['iterateSearchDocuments']>
  ) {
    const [query, filters, selected] = args;
    for await (const batch of this.iterateDocuments()) {
      const matches = batch.filter((row) =>
        matchHeaderFilters(row.document, query, filters, selected),
      );
      if (matches.length) yield matches;
    }
  }
  protected override statusInputs(): ReturnType<IndexedDbIndexReader['statusInputs']> {
    return this.primaryRead({ op: 'primaryRead', action: 'status' }, () => super.statusInputs());
  }
  override folderCounts() {
    return this.primaryRead<readonly FolderCounts[]>({ op: 'primaryRead', action: 'counts' }, () =>
      super.folderCounts(),
    );
  }
  protected override async countSnapshot(revision: number) {
    const counts = await sqliteCounts(revision);
    if (counts) return { counts, sqlite: true };
    await this.requireFallback();
    return { counts: await super.folderCounts(), sqlite: false };
  }
  override async *iterateRanked(
    ...args: Parameters<SearchWorkerReader['iterateRanked']>
  ): AsyncGenerator<readonly StoredDocument[]> {
    const [
      query,
      mode,
      filters,
      selected,
      contacts,
      meta,
      cancelled,
      sortOrder,
      romaji,
      fullQuery,
    ] = args;
    const folders = filters.folderKeys.length
      ? filters.folderKeys.filter((k) => selected.has(k))
      : [...selected];
    if (!folders.length) return;
    const selectStarted = performance.now();
    const selection = await selectSqlite(meta.revision, {
      query,
      filters,
      folders,
      ...prepareSqliteSeed(query, mode, filters.targetFields, contacts, romaji, fullQuery),
      ascending: sortOrder === 'asc',
    });
    const matchTerms = (fullQuery ?? query).terms;
    const headerOnly = !matchTerms.some(
      (term) =>
        term.field !== 'reading' &&
        (termSearchesField(term, 'body', filters.targetFields) ||
          termSearchesField(term, 'attachment', filters.targetFields) ||
          termSearchesField(term, 'file', filters.targetFields)),
    );
    const seen = new Set<number>();
    if (selection) {
      performanceRecorder.record('storage.read', Math.max(0, performance.now() - selectStarted));
      this.useSnapshot(selection.epoch, selection.seq);
      const bodyIds = selection.bodyIds && new Set(selection.bodyIds);
      const needsBody = (id: number) => !headerOnly && (!bodyIds || bodyIds.has(id));
      let complete = true;
      for (let i = 0; i < selection.ids.length;) {
        if (cancelled()) return;
        let loaded = 0;
        const rows = await performanceRecorder.measure(
          'storage.read',
          async () => {
            const batch = await this.readCandidates(
              selection.epoch,
              selection.seq,
              selection.ids.slice(i, i + (i === 0 ? 100 : 500)),
              needsBody,
            );
            loaded = batch?.length ?? 0;
            return batch;
          },
          () => loaded,
        );
        if (!rows) {
          complete = false;
          break;
        }
        i += rows.length;
        const matches = rows.filter(({ document }) =>
          matchHeaderFilters(document, query, filters, selected),
        );
        for (const row of matches) seen.add(row.document.docNo);
        if (matches.length) yield matches;
      }
      if (complete) return;
    }
    this.useSnapshot(-1, -1);
    await this.requireFallback();
    for await (const rows of super.iterateRanked(...args)) {
      if (cancelled()) return;
      const fresh = seen.size ? rows.filter((r) => !seen.has(r.document.docNo)) : rows;
      if (fresh.length) yield fresh;
    }
  }
}
