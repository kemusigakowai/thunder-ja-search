import { limitStoredContent } from '../content-level';
import { prepareQuery } from '../../search/prepared-query';
import { listCustomAliases } from '../custom-alias-store';
import { readingCandidates } from '../header-reading-index';
import { matchesRomajiHeader, prepareRomajiTerm, type RomajiTerm } from '../../search/romaji';
import { readHeaderContents } from '../header-contents';
import { compareSearchHits } from '../../search/result-order';
import { NORMALIZATION_VERSION } from '../../search/text-normalizer';
import { INITIAL_META } from '../../domain/models';
import { performanceRecorder } from '../../diagnostics/performance-recorder';
import type {
  ContactRecord,
  DocumentRecord,
  FolderRecord,
  IndexJob,
  IndexMeta,
  IndexStatus,
  ParsedQuery,
  SearchFilters,
  SearchMode,
  SortOrder,
  StoredDocument,
} from '../../domain/models';
import { matchHeaderFilters } from '../../search/document-matcher';
import { readIndexMeta, requestValue, transactionDone } from '../index-database';
import {
  decodeContact,
  decodeContent,
  decodeDocument,
  decodeFolder,
  decodeJob,
  decodeMeta,
} from '../record-decoders';
import {
  decodeFolderCounts,
  emptyFileCoverage,
  legacyFileCoverage,
  type FolderCounts,
} from '../folder-counts';
import { normalizeText } from '../../search/text-normalizer';
import { POSTING_SHARD_SIZE } from '../../domain/limits';
import {
  iterateCandidates,
  candidateNumbers,
  hasPostingSeed,
  readCandidateBatch,
  readCandidateBatchInTransaction,
  type AliasCandidates,
} from './posting-index';

const READ_BATCH_SIZE = 100;

export class IndexedDbIndexReader {
  constructor(protected readonly db: IDBDatabase) {}

  async readMeta(): Promise<IndexMeta> {
    const tx = this.db.transaction('meta');
    const done = transactionDone(tx);
    const value: unknown = await requestValue(tx.objectStore('meta').get('index'));
    await done;
    return value === undefined ? INITIAL_META : decodeMeta(value);
  }

  private async all<T>(store: string, decode: (value: unknown) => T): Promise<readonly T[]> {
    const tx = this.db.transaction(store);
    const done = transactionDone(tx);
    const values: unknown[] = await requestValue(tx.objectStore(store).getAll());
    await done;
    return values.map(decode);
  }

  folderCounts(): Promise<readonly FolderCounts[]> {
    return this.all('folderCounts', decodeFolderCounts);
  }

  protected async countSnapshot(
    _revision: number,
  ): Promise<{ counts: readonly FolderCounts[]; sqlite: boolean }> {
    return { counts: await this.folderCounts(), sqlite: false };
  }

  readScope(): Promise<readonly FolderRecord[]> {
    return this.all('folderStates', decodeFolder);
  }
  readAliases() {
    return listCustomAliases(this.db);
  }
  readContacts(): Promise<readonly ContactRecord[]> {
    return this.all('contacts', decodeContact);
  }
  readJobs(): Promise<readonly IndexJob[]> {
    return this.all('jobs', decodeJob);
  }

  /** Posting diagnostics and unranked reference benchmarks. */
  iterateCandidates(
    query: ParsedQuery,
    mode: SearchMode,
    filters?: SearchFilters,
    selectedFolders?: ReadonlySet<string>,
  ): AsyncGenerator<readonly StoredDocument[]> {
    return iterateCandidates(this.db, query, mode, filters, selectedFolders);
  }

  private async *dateBatches(
    query: ParsedQuery,
    filters: SearchFilters,
    selected: ReadonlySet<string>,
    meta: IndexMeta,
    cancelled: () => boolean,
    order: SortOrder,
    candidates?: ReadonlySet<number>,
    readingSeed?: RomajiTerm,
  ): AsyncGenerator<readonly StoredDocument[]> {
    const folders = filters.folderKeys.length
      ? filters.folderKeys.filter((key) => selected.has(key))
      : [...selected];
    if (!folders.length) return;
    const prefix = folders.length === 1 ? folders : [];
    const from = Math.max(query.fromInclusiveMs ?? -Infinity, filters.fromInclusiveMs ?? -Infinity);
    const until = Math.min(query.toExclusiveMs ?? Infinity, filters.toExclusiveMs ?? Infinity);
    if (from >= until) return;
    const headersOnly = meta.contentLevel === 'headers';
    const first = [...prefix, 1 - until, 0];
    const datedLast = [...prefix, from === -Infinity ? Number.MAX_SAFE_INTEGER : -from, Infinity];
    const includeUndated = from === -Infinity && until === Infinity;
    // DB v2 stores negative timestamps. Reverse only the dated range; null dates stay at the end.
    const ranges =
      order === 'asc'
        ? [
            { first, last: datedLast, reverse: true },
            ...(includeUndated
              ? [
                  {
                    first: [...prefix, Infinity, 0],
                    last: [...prefix, Infinity, Infinity],
                    reverse: false,
                  },
                ]
              : []),
          ]
        : [
            {
              first,
              last: includeUndated ? [...prefix, Infinity, Infinity] : datedLast,
              reverse: false,
            },
          ];
    // A timestamp edit between transactions can move an already returned header past the cursor.
    // One bit per document number avoids counting that message twice during a live scan.
    const seen = new Map<number, Uint8Array>();
    const firstVisit = (docNo: number) => {
      const shard = Math.floor(docNo / POSTING_SHARD_SIZE);
      const offset = docNo % POSTING_SHARD_SIZE;
      let bits = seen.get(shard);
      if (!bits) {
        bits = new Uint8Array(POSTING_SHARD_SIZE / 8);
        seen.set(shard, bits);
      }
      const byte = offset >>> 3;
      const mask = 1 << (offset & 7);
      const flags = bits[byte] ?? 0;
      if (flags & mask) return false;
      bits[byte] = flags | mask;
      return true;
    };
    for (const segment of ranges) {
      let resume: IDBValidKey | undefined;
      while (!cancelled()) {
        const tx = this.db.transaction(
          headersOnly ? 'documents' : ['documents', 'documentContents'],
        );
        const done = transactionDone(tx);
        const index = tx
          .objectStore('documents')
          .index(prefix.length ? 'folderSentAtMs' : 'sentAtMs');
        const range = segment.reverse
          ? IDBKeyRange.bound(segment.first, resume ?? segment.last, false, resume !== undefined)
          : IDBKeyRange.bound(resume ?? segment.first, segment.last, resume !== undefined);
        const rows: unknown[] = segment.reverse
          ? await new Promise<unknown[]>((resolve, reject) => {
              const values: unknown[] = [];
              const request = index.openCursor(range, 'prev');
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const cursor = request.result;
                if (cursor) values.push(cursor.value);
                if (!cursor || values.length === READ_BATCH_SIZE) resolve(values);
                else cursor.continue();
              };
            })
          : await requestValue(index.getAll(range, READ_BATCH_SIZE));
        const headers = rows.map(decodeDocument);
        const matches = headers.filter(
          (document) =>
            matchHeaderFilters(document, query, filters, selected) &&
            (!candidates ||
              candidates.has(document.docNo) ||
              (readingSeed && matchesRomajiHeader(document, readingSeed))) &&
            firstVisit(document.docNo),
        );
        const batch = await readHeaderContents(tx, meta.generation, matches, meta.contentLevel);
        await done;
        if (cancelled()) return;
        if (batch.length) yield batch;
        const tail = headers.at(-1);
        if (!tail || headers.length < READ_BATCH_SIZE) break;
        resume = [...prefix, tail.sentAtMs === null ? Infinity : -tail.sentAtMs, tail.docNo];
      }
    }
  }

  private async aliasCandidates(
    query: ParsedQuery,
    mode: SearchMode,
    contacts: readonly ContactRecord[],
    cancelled: () => boolean,
  ): Promise<AliasCandidates> {
    const result: AliasCandidates = new Map();
    if (!contacts.length) return result;
    const terms = prepareQuery(query, mode).flatMap((term, index) => {
      if (
        term.excluded ||
        (term.field !== null &&
          term.field !== 'person' &&
          term.field !== 'from' &&
          term.field !== 'to')
      )
        return [];
      const addresses = new Set(
        contacts
          .filter((contact) =>
            contact.names.some((name) => {
              const normalized = normalizeText(name, mode);
              return term.needles.some((needle) => normalized.includes(needle));
            }),
          )
          .flatMap((contact) => contact.addresses.map((address) => address.trim().toLowerCase())),
      );
      return addresses.size ? [{ index, field: term.field, addresses }] : [];
    });
    if (!terms.length) return result;
    for (const term of terms) {
      for (const address of term.addresses) {
        const lookup: ParsedQuery = {
          terms: [
            {
              field: term.field === 'to' || term.field === 'from' ? term.field : 'person',
              text: address,
            },
          ],
          fromInclusiveMs: null,
          toExclusiveMs: null,
        };
        for await (const numbers of candidateNumbers(this.db, lookup, 'normalized')) {
          if (cancelled()) return result;
          const first = numbers[0];
          if (first === undefined) continue;
          const shard = Math.floor((first - 1) / POSTING_SHARD_SIZE);
          const byTerm = result.get(shard) ?? new Map<number, number[]>();
          result.set(shard, byTerm);
          byTerm.set(term.index, [...(byTerm.get(term.index) ?? []), ...numbers]);
        }
      }
    }
    return result;
  }

  async *iterateRanked(
    query: ParsedQuery,
    mode: SearchMode,
    filters: SearchFilters,
    selected: ReadonlySet<string>,
    contacts: readonly ContactRecord[],
    meta: IndexMeta,
    cancelled: () => boolean,
    sortOrder: SortOrder = 'desc',
    romaji = false,
    _fullQuery?: ParsedQuery,
  ): AsyncGenerator<readonly StoredDocument[]> {
    let possible: Set<number> | undefined;
    let readingSeed: RomajiTerm | undefined;
    if (
      meta.indexStrategy === 'ngram' &&
      meta.postingsComplete &&
      meta.postingsNormalizationVersion === NORMALIZATION_VERSION &&
      hasPostingSeed(query, mode, filters.targetFields)
    ) {
      // 読みを展開しない語があれば、その語の索引で候補を絞れる。すべて展開する場合は
      // 1語を選び、英字の索引またはヘッダーの読みに一致した候補だけ本文を取得する。
      let seedQuery = query;
      if (romaji) {
        const fixed = query.terms.filter(
          (term) => !prepareRomajiTerm(term, mode, filters.targetFields),
        );
        seedQuery = { ...query, terms: fixed };
        if (!hasPostingSeed(seedQuery, mode, filters.targetFields)) {
          const seed = query.terms.find(
            (term) => !term.excluded && prepareRomajiTerm(term, mode, filters.targetFields),
          );
          if (seed) {
            seedQuery = { ...query, terms: [seed] };
            readingSeed = prepareRomajiTerm(seed, mode, filters.targetFields) ?? undefined;
          }
        }
      }
      const aliases = await this.aliasCandidates(seedQuery, mode, contacts, cancelled);
      possible = new Set<number>();
      for await (const shard of candidateNumbers(
        this.db,
        seedQuery,
        mode,
        aliases,
        filters.targetFields,
      )) {
        if (cancelled()) return;
        for (const n of shard) possible.add(n);
      }
    }
    if (readingSeed && possible) {
      const prepared = await readingCandidates(this.db, readingSeed.pattern);
      if (prepared) {
        for (const number of prepared) possible.add(number);
        readingSeed = undefined;
      }
    }
    if (readingSeed || !possible || possible.size > 512) {
      yield* this.dateBatches(
        query,
        filters,
        selected,
        meta,
        cancelled,
        sortOrder,
        possible,
        readingSeed,
      );
      return;
    }
    if (!possible.size || cancelled()) return;
    const headersOnly = meta.contentLevel === 'headers';
    if (possible.size === 1) {
      yield await readCandidateBatch(
        this.db,
        meta.generation,
        [...possible],
        query,
        filters,
        selected,
        false,
        meta.contentLevel,
      );
      return;
    }
    const stores = headersOnly ? ['documents', 'meta'] : ['documents', 'meta', 'documentContents'];
    const tx = this.db.transaction(stores);
    const done = transactionDone(tx);
    const store = tx.objectStore('documents').index('docNo');
    const rows = await Promise.all([...possible].map((n) => requestValue<unknown>(store.get(n))));
    const headers = rows
      .filter((row) => row !== undefined)
      .map(decodeDocument)
      .sort((a, b) => compareSearchHits(a, b, sortOrder));
    const passesFilters = (header: DocumentRecord) =>
      matchHeaderFilters(header, query, filters, selected);
    const first = await readHeaderContents(
      tx,
      meta.generation,
      headers.slice(0, READ_BATCH_SIZE).filter(passesFilters),
      meta.contentLevel,
    );
    const revision =
      headers.length > READ_BATCH_SIZE ? (await readIndexMeta(tx)).revision : meta.revision;
    await done;
    if (cancelled()) return;
    if (first.length) yield first;
    for (let i = READ_BATCH_SIZE; i < headers.length; i += READ_BATCH_SIZE) {
      if (cancelled()) return;
      const part = headers.slice(i, i + READ_BATCH_SIZE);
      const batchTx = this.db.transaction(stores);
      const complete = transactionDone(batchTx);
      const current = await readIndexMeta(batchTx);
      // Between yields a synchronizer may have replaced a header and its body together.
      // Only that exceptional path needs the current headers again.
      const batch =
        current.revision === revision
          ? await readHeaderContents(
              batchTx,
              meta.generation,
              part.filter(passesFilters),
              meta.contentLevel,
            )
          : await readCandidateBatchInTransaction(
              batchTx,
              meta.generation,
              part.map((d) => d.docNo),
              query,
              filters,
              selected,
              false,
              meta.contentLevel,
            );
      await complete;
      if (cancelled()) return;
      if (batch.length) yield batch;
    }
  }

  async getDocument(docId: string): Promise<StoredDocument | undefined> {
    const tx = this.db.transaction(['documents', 'documentContents', 'meta']);
    const done = transactionDone(tx);
    const raw: unknown = await requestValue(tx.objectStore('documents').get(docId));
    const document = raw === undefined ? undefined : decodeDocument(raw);
    if (!document) {
      await done;
      return undefined;
    }
    const rawMeta: unknown = await requestValue(tx.objectStore('meta').get('index'));
    const meta = rawMeta === undefined ? INITIAL_META : decodeMeta(rawMeta);
    const rawContent: unknown = await requestValue(
      tx.objectStore('documentContents').get([meta.generation, document.docNo]),
    );
    const content = rawContent === undefined ? undefined : decodeContent(rawContent);
    await done;
    return content ? limitStoredContent({ document, content }, meta.contentLevel) : undefined;
  }

  /** Read the visible page, including header-only records, on a single snapshot. */
  async getDocuments(
    docIds: readonly string[],
    allowPartial = false,
  ): Promise<readonly StoredDocument[]> {
    if (docIds.length > 200) throw new Error('invalid_document_batch');
    const tx = this.db.transaction(['documents', 'documentContents', 'meta']);
    const done = transactionDone(tx);
    const rawMeta: unknown = await requestValue(tx.objectStore('meta').get('index'));
    const meta = rawMeta === undefined ? INITIAL_META : decodeMeta(rawMeta);
    const store = tx.objectStore('documents');
    let headers: DocumentRecord[];
    if (allowPartial) {
      headers = [];
      let bytes = 0;
      const budget = 2 * 1024 * 1024;
      for (const id of docIds) {
        const raw: unknown = await requestValue(store.get(id));
        if (raw === undefined) break;
        const header = decodeDocument(raw);
        headers.push(header);
        // Use metadata so sizing a result page never expands a lazy IDB body.
        if (meta.contentLevel !== 'headers') {
          bytes += header.sizeBytes || budget;
          if (bytes >= budget) break;
        }
      }
    } else {
      const rows: unknown[] = await Promise.all(docIds.map((id) => requestValue(store.get(id))));
      headers = rows.filter((raw) => raw !== undefined).map(decodeDocument);
    }
    const batch = await readHeaderContents(tx, meta.generation, headers, meta.contentLevel);
    await done;
    return batch;
  }

  /** Full store traversal used by maintenance and reconciliation. */
  async *iterateDocuments(): AsyncGenerator<readonly StoredDocument[]> {
    let lastKey: string | undefined;
    while (true) {
      const tx = this.db.transaction(['documents', 'documentContents', 'meta']);
      const done = transactionDone(tx);
      const rawMeta: unknown = await requestValue(tx.objectStore('meta').get('index'));
      const meta = rawMeta === undefined ? INITIAL_META : decodeMeta(rawMeta);
      const rows: unknown[] = await requestValue(
        tx
          .objectStore('documents')
          .getAll(lastKey ? IDBKeyRange.lowerBound(lastKey, true) : undefined, 100),
      );
      const documents = rows.map(decodeDocument);
      const batch = await Promise.all(
        documents.map(async (document): Promise<StoredDocument | undefined> => {
          if (!document) return undefined;
          const value: unknown = await requestValue(
            tx.objectStore('documentContents').get([meta.generation, document.docNo]),
          );
          const content = value === undefined ? undefined : decodeContent(value);
          return content ? limitStoredContent({ document, content }, meta.contentLevel) : undefined;
        }),
      );
      await done;
      if (rows.length === 0) return;
      const last = documents[documents.length - 1];
      if (!last) throw new Error('storage_record_invalid');
      lastKey = last.docId;
      yield batch.filter((value): value is StoredDocument => value !== undefined);
    }
  }

  /** ヘッダー条件で除外した本文は読まず、残った本文を同じtransactionで取得する。 */
  /** Reference traversal used by local-mail benchmarks. */
  async *iterateSearchDocuments(
    query: ParsedQuery,
    filters: SearchFilters,
    selectedFolders?: ReadonlySet<string>,
  ): AsyncGenerator<readonly StoredDocument[]> {
    for await (const headers of this.iterateHeaders()) {
      const documents = headers.filter((document) =>
        matchHeaderFilters(document, query, filters, selectedFolders),
      );
      if (documents.length === 0) continue;
      const started = performance.now();
      let batch: StoredDocument[];
      try {
        const tx = this.db.transaction(['documentContents', 'meta']);
        const done = transactionDone(tx);
        const rawMeta: unknown = await requestValue(tx.objectStore('meta').get('index'));
        const meta = rawMeta === undefined ? INITIAL_META : decodeMeta(rawMeta);
        const contents = tx.objectStore('documentContents');
        const rows = await Promise.all(
          documents.map(async (document): Promise<StoredDocument | undefined> => {
            const raw: unknown = await requestValue(
              contents.get([meta.generation, document.docNo]),
            );
            return raw === undefined
              ? undefined
              : limitStoredContent({ document, content: decodeContent(raw) }, meta.contentLevel);
          }),
        );
        await done;
        batch = rows.filter((row): row is StoredDocument => row !== undefined);
      } finally {
        performanceRecorder.record(
          'storage.read',
          Math.max(0, performance.now() - started),
          documents.length,
        );
      }
      if (batch.length > 0) yield batch;
    }
  }

  /** 本文を読まず、documents.folderKey indexからヘッダーだけを最大100件ずつ返す。 */
  /** A crowded timestamp bucket is left for the ordinary full-folder reconciliation. */
  async hasHeaderFingerprint(
    folderKey: string,
    fingerprint: string,
    sentAtMs: number | null,
  ): Promise<boolean> {
    const date = sentAtMs === null ? Infinity : -sentAtMs;
    const rows: unknown[] = await requestValue(
      this.db
        .transaction('documents')
        .objectStore('documents')
        .index('folderSentAtMs')
        .getAll(IDBKeyRange.bound([folderKey, date, 0], [folderKey, date, Infinity]), 65),
    );
    return (
      rows.length > 64 || rows.some((row) => decodeDocument(row).headerFingerprint === fingerprint)
    );
  }

  async *iterateHeaders(
    folderKey?: string,
    batchSize = READ_BATCH_SIZE,
  ): AsyncGenerator<readonly DocumentRecord[]> {
    let lastDocId: string | undefined;
    while (true) {
      const resumeDocId = lastDocId;
      const tx = this.db.transaction('documents');
      const done = transactionDone(tx);
      const store = tx.objectStore('documents');
      const source = folderKey === undefined ? store : store.index('folderKey');
      const range =
        folderKey === undefined
          ? lastDocId === undefined
            ? undefined
            : IDBKeyRange.lowerBound(lastDocId, true)
          : IDBKeyRange.only(folderKey);
      // 全体走査はgetAllでまとめて読み、1件ごとのcursorイベントを省く。
      if (folderKey === undefined) {
        const values: unknown[] = await requestValue(store.getAll(range, batchSize));
        await done;
        const documents = values.map(decodeDocument);
        const last = documents.at(-1);
        if (last === undefined) return;
        lastDocId = last.docId;
        yield documents;
        if (documents.length < batchSize) return;
        continue;
      }
      const rows: DocumentRecord[] = [];
      let pageLastDocId: string | undefined;
      let exhausted = false;
      let cursorRequest: IDBRequest<IDBCursorWithValue | null>;
      try {
        cursorRequest = source.openCursor(range);
      } catch (error: unknown) {
        try {
          tx.abort();
        } catch {
          // すでに終了したtransactionでは元の例外を返す。
        }
        throw error;
      }
      const batch = new Promise<void>((resolve, reject) => {
        cursorRequest.onerror = () => reject(new Error('storage_request_failed'));
        cursorRequest.onsuccess = () => {
          try {
            const cursor = cursorRequest.result;
            if (cursor === null) {
              exhausted = true;
              resolve();
              return;
            }
            const primaryKey = String(cursor.primaryKey);
            if (folderKey !== undefined && resumeDocId !== undefined && primaryKey <= resumeDocId) {
              if (primaryKey === resumeDocId) cursor.continue();
              else cursor.continuePrimaryKey(folderKey, resumeDocId);
              return;
            }
            rows.push(decodeDocument(cursor.value));
            pageLastDocId = primaryKey;
            if (rows.length >= READ_BATCH_SIZE) {
              resolve();
              return;
            }
            cursor.continue();
          } catch (error: unknown) {
            reject(error);
            try {
              tx.abort();
            } catch {
              // すでに終了したtransactionでは元の例外を返す。
            }
          }
        };
      });
      await Promise.all([batch, done]);
      if (pageLastDocId !== undefined) lastDocId = pageLastDocId;
      if (rows.length > 0) yield rows;
      if (exhausted) return;
    }
  }

  async fileCoverage(selected: ReadonlySet<string>) {
    if (selected.size === 0) return emptyFileCoverage();
    return this.sumFileCoverage(
      (await this.folderCounts()).filter((row) => selected.has(row.folderKey)),
    );
  }

  private async sumFileCoverage(rows: readonly FolderCounts[]) {
    const total = emptyFileCoverage();
    const missing = rows.filter((row) => row.fileCoverage === undefined);
    const counts = rows.flatMap((row) => (row.fileCoverage ? [row.fileCoverage] : []));
    if (missing.length > 0) {
      const tx = this.db.transaction('documents');
      const done = transactionDone(tx);
      const legacy = await legacyFileCoverage(
        tx.objectStore('documents'),
        missing.map((row) => row.folderKey),
      );
      for (const coverage of legacy.values()) counts.push(coverage);
      await done;
    }
    for (const count of counts) {
      total.checked += count.checked;
      total.pending += count.pending;
      total.partial += count.partial;
    }
    return total;
  }

  protected async statusInputs() {
    const meta = await this.readMeta();
    const [scope, snapshot, jobs, pendingSqliteClear] = await Promise.all([
      this.readScope(),
      this.countSnapshot(meta.revision),
      this.readJobs(),
      this.hasPendingSqliteClear(),
    ]);
    return {
      meta,
      scope,
      snapshot,
      jobs,
      storageBackend: 'indexeddb' as NonNullable<IndexStatus['storageBackend']>,
      pendingClearBackends: pendingSqliteClear
        ? (['sqlite'] as readonly ('sqlite' | 'indexeddb')[])
        : ([] as readonly ('sqlite' | 'indexeddb')[]),
    };
  }
  private async hasPendingSqliteClear(): Promise<boolean> {
    const tx = this.db.transaction('meta');
    const done = transactionDone(tx);
    const value = await requestValue(tx.objectStore('meta').get('sqliteClearPending'));
    await done;
    return value === true;
  }
  async status(folderKeys: readonly string[] = [], includeFiles = false): Promise<IndexStatus> {
    const { meta, scope, snapshot, jobs, storageBackend, pendingClearBackends } =
      await this.statusInputs();
    const requested = new Set(folderKeys);
    const selected = new Set(
      scope
        .filter(
          (folder) => folder.isSelected && (!requested.size || requested.has(folder.folderKey)),
        )
        .map((folder) => folder.folderKey),
    );
    let documentCount = 0,
      readyCount = 0,
      pendingCount = 0,
      failedCount = 0,
      encryptedCount = 0,
      unavailableCount = 0,
      recheckFailedCount = 0;
    const counts = snapshot.counts.filter((row) => selected.has(row.folderKey));
    for (const row of counts) {
      documentCount += row.documentCount;
      readyCount += row.ready;
      pendingCount += row.pending;
      failedCount += row.failed;
      encryptedCount += row.encrypted;
      unavailableCount += row.unavailable;
      recheckFailedCount += row.recheckFailed ?? 0;
    }
    // 新しいジョブはfolderKeyで判定し、旧形式だけヘッダーを照合する。
    let retryWaitingCount = 0;
    const now = Date.now();
    const waiting = jobs.filter((job) => job.state === 'retry_wait' && job.nextRunAtMs > now);
    const legacy = waiting.filter((job) => job.folderKey === undefined);
    retryWaitingCount = waiting.filter(
      (job) => job.folderKey !== undefined && selected.has(job.folderKey),
    ).length;
    if (legacy.length > 0 && selected.size > 0) {
      for (let start = 0; start < legacy.length; start += 100) {
        const rows = await this.getDocuments(
          legacy.slice(start, start + 100).map((job) => job.docId),
        );
        retryWaitingCount += rows.filter(({ document }) => selected.has(document.folderKey)).length;
      }
    }
    const isNgramReady =
      snapshot.sqlite ||
      (meta.indexStrategy === 'ngram' &&
        meta.postingsComplete &&
        meta.postingsNormalizationVersion === NORMALIZATION_VERSION);
    return {
      contentLevel: meta.contentLevel ?? (meta.scopeRevision || selected.size ? 'files' : 'body'),
      ...(includeFiles && (meta.contentLevel ?? 'files') === 'files'
        ? { fileCoverage: await this.sumFileCoverage(counts) }
        : {}),
      revision: meta.revision,
      generation: meta.generation,
      ...(pendingClearBackends.length ? { pendingClearBackends } : {}),
      isNgramReady,
      phase: meta.isRunning
        ? (meta.indexPhase ?? 'fetching')
        : meta.postingsBuild
          ? 'indexing'
          : isNgramReady
            ? 'ready'
            : 'idle',
      indexedDocumentCount: meta.postingsBuild?.processed ?? (isNgramReady ? documentCount : 0),
      indexDocumentTotal: meta.postingsBuild?.total ?? documentCount,
      isRebuilding: meta.postingsBuild !== undefined && meta.postingsBuild !== null,
      documentCount,
      readyCount,
      pendingCount,
      failedCount,
      encryptedCount,
      unavailableCount,
      recheckFailedCount,
      retryWaitingCount,
      storageBackend,
      isRunning: meta.isRunning,
      isPaused: meta.isPaused,
      discoveredCount: meta.discoveredCount,
      lastCheckedAtMs: meta.lastCheckedAtMs,
      pauseReason: meta.isPaused ? (meta.pauseReason ?? 'user') : null,
      nextRetryAtMs: meta.nextRetryAtMs ?? null,
      consecutiveErrors: meta.consecutiveErrors ?? 0,
      failedFolders: meta.failedFolders?.filter((folder) => selected.has(folder.folderKey)) ?? [],
      lastErrorCode: meta.lastErrorCode ?? null,
    };
  }
}
