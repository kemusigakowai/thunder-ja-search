import { prepareHeaderMatches } from '../search/header-matches';
import { formatFolderDisplayName } from '../domain/folder-display-name';
import { readStructuredQuery } from '../search/structured-query';
import { matchingAliases } from '../search/custom-alias';
import { createDocumentPreview } from '../search/document-preview';
import { MissingReadingDictionary } from '../search/readings';
import { hasRomajiTerms } from '../search/romaji';
import { isSearchMode, isTargetField } from '../domain/models';
import { loadReadings } from './reading-dictionary';
import { performanceRecorder } from '../diagnostics/performance-recorder';
import { SEARCH_CONTEXT_TTL_MS, SEARCH_PAGE_SIZE } from '../domain/limits.js';
import { createResultPresentation, recipientPresentation } from '../search/result-snippet.js';
import {
  prepareContentMatcher,
  RankedDocumentValues,
  termSearchesField,
} from '../search/document-matcher.js';
import { parseSearchQuery, parseStructuredQuery } from '../search/query-parser.js';
import { groupMatches, threadRefFields } from '../search/threads';
import { prepareRelevance } from '../search/relevance';
import { compareSearchHits } from '../search/result-order.js';
import type { DocumentRecord, SearchHit, SearchPage, StoredDocument } from '../domain/models.js';
import {
  decodeRequest,
  isObject,
  refSize,
  sameSnapshot,
  type ResultRef,
  type SearchContext,
  type SearchWorkerReader,
  type WorkerSearchReply,
} from './search-request-decoder';
import { hydrateResultRefs } from './thread-hydrator';
export type { SearchWorkerReader, WorkerSearchReply } from './search-request-decoder';

const PREVIEW_DELAY_MS = 150;
const RESULT_CACHE_LIMIT = 8 * 1024 * 1024;

/** Only a lookup that actually encounters an uncached reading needs the packaged TSV.
 * Retry outside the read transaction. The background owns all persistent updates. */
async function withReadingDictionary(read: (retry: boolean) => Promise<void>) {
  try {
    await read(false);
  } catch (error) {
    if (!(error instanceof MissingReadingDictionary)) throw error;
    try {
      await loadReadings();
    } catch {
      throw new Error('reading_dictionary_unavailable');
    }
    await read(true);
  }
}

export class SearchWorkerHost {
  private readonly cursors = new Map<string, SearchContext>();
  private readonly running = new Map<string, { isCancelled: boolean }>();
  private isDisposed = false;
  private readonly groupedMatchIds = new WeakMap<readonly ResultRef[], ReadonlySet<string>>();
  constructor(
    private readonly reader: SearchWorkerReader,
    private readonly emit: (reply: WorkerSearchReply) => void,
    private readonly now: () => number = Date.now,
    private readonly createToken: () => string = () => crypto.randomUUID(),
    private readonly yieldControl: () => Promise<void> = () =>
      new Promise((resolve) => setTimeout(resolve, 0)),
  ) {}
  private reply(requestId: string, type: WorkerSearchReply['type'], payload: unknown = {}): void {
    if (!this.isDisposed) this.emit({ version: 1, requestId, type, payload });
  }
  async handle(input: unknown): Promise<void> {
    if (this.isDisposed) return;
    if (
      isObject(input) &&
      input.version === 1 &&
      typeof input.requestId === 'string' &&
      input.requestId.length > 0 &&
      input.requestId.length <= 200 &&
      (input.type === 'diagnostics.read' || input.type === 'diagnostics.clear')
    ) {
      if (input.type === 'diagnostics.clear') performanceRecorder.clear();
      this.reply(input.requestId, 'diagnostics.snapshot', performanceRecorder.snapshot());
      return;
    }
    if (
      isObject(input) &&
      input.version === 1 &&
      input.type === 'search.previewDocument' &&
      typeof input.requestId === 'string' &&
      input.requestId.length > 0 &&
      input.requestId.length <= 200
    ) {
      const args = input.payload;
      if (
        isObject(args) &&
        typeof args.docId === 'string' &&
        args.docId.length > 0 &&
        typeof args.query === 'string' &&
        isSearchMode(args.mode) &&
        (args.targets === undefined ||
          (Array.isArray(args.targets) && args.targets.every(isTargetField)))
      ) {
        const structured = readStructuredQuery(args.structuredQuery);
        if (args.structuredQuery !== undefined && !structured) {
          this.reply(input.requestId, 'search.document', null);
          return;
        }
        const parsed = structured ? parseStructuredQuery(structured) : parseSearchQuery(args.query);
        if (parsed.ok) {
          try {
            const before = await this.reader.readMeta();
            const saved =
              typeof args.searchRequestId === 'string'
                ? [...this.cursors.values()].find(
                    (context) => context.requestId === args.searchRequestId,
                  )
                : undefined;
            const expandRomaji =
              args.romaji === true && hasRomajiTerms(parsed.value, args.mode, args.targets);
            const current =
              saved &&
              saved.payload.mode === args.mode &&
              saved.payload.text === args.query &&
              saved.payload.useContacts === (args.useContacts === true) &&
              !!saved.payload.romaji === expandRomaji &&
              JSON.stringify(saved.payload.structuredQuery ?? null) ===
                JSON.stringify(structured ?? null) &&
              JSON.stringify(saved.payload.filters.targetFields ?? null) ===
                JSON.stringify(args.targets ?? null) &&
              sameSnapshot(saved.snapshot, before, saved.usesContacts) &&
              saved.expiresAtMs > this.now()
                ? saved
                : undefined;
            const [scope, rows, aliases, contacts] = await Promise.all([
              this.reader.readScope(),
              this.reader.getDocuments?.([args.docId]),
              current ? [] : (this.reader.readAliases?.() ?? []),
              !current && args.useContacts === true ? this.reader.readContacts() : [],
            ]);
            const doc = rows?.[0];
            const { requestId } = input;
            const { mode, targets } = args;
            await withReadingDictionary(async () => {
              const latest = await this.reader.readMeta();
              if (
                !doc ||
                doc.document.docId !== args.docId ||
                doc.content.generation !== before.generation ||
                before.revision !== latest.revision ||
                !sameSnapshot(before, latest, args.useContacts === true) ||
                !scope.some(
                  (folder) => folder.isSelected && folder.folderKey === doc.document.folderKey,
                )
              ) {
                this.reply(requestId, 'search.document', null);
                return;
              }
              const hideBody =
                latest.contentLevel === 'headers' || doc.content.bodyState.kind === 'encrypted';
              const previewRow = hideBody
                ? {
                    ...doc,
                    content: {
                      ...doc.content,
                      values: [],
                      bodyState:
                        doc.content.bodyState.kind === 'ready'
                          ? { kind: 'pending' as const }
                          : doc.content.bodyState,
                    },
                  }
                : doc;
              this.reply(
                requestId,
                'search.document',
                createDocumentPreview(
                  previewRow,
                  parsed.value,
                  mode,
                  targets,
                  {
                    excludeQuotes: args.excludeQuotes === true,
                    excludeSignatures: args.excludeSignatures === true,
                  },
                  current?.headers ??
                    prepareHeaderMatches(
                      parsed.value,
                      mode,
                      contacts,
                      targets,
                      expandRomaji,
                      aliases,
                    ),
                ),
              );
            });
          } catch {
            this.reply(input.requestId, 'search.document', null);
          }
          return;
        }
      }
      this.reply(input.requestId, 'search.document', null);
      return;
    }
    if (
      isObject(input) &&
      input.version === 1 &&
      input.type === 'search.validate' &&
      typeof input.requestId === 'string' &&
      input.requestId.length <= 200 &&
      isObject(input.payload) &&
      typeof input.payload.cursor === 'string'
    ) {
      const context = this.cursors.get(input.payload.cursor);
      let valid = false;
      if (context && context.requestId === input.requestId && context.expiresAtMs > this.now()) {
        try {
          const latest = await this.reader.readMeta();
          valid =
            latest.revision === context.snapshot.revision &&
            sameSnapshot(context.snapshot, latest, context.usesContacts);
        } catch {
          /* A changed or unavailable index requires a fresh search. */
        }
      }
      this.reply(input.requestId, 'search.validated', valid);
      return;
    }
    const request = decodeRequest(input);
    if (request === null) {
      const requestId =
        isObject(input) && typeof input.requestId === 'string' ? input.requestId : '';
      this.reply(requestId, 'search.failed', { code: 'invalid_request' });
      return;
    }
    for (const [cursor, context] of this.cursors)
      if (context.expiresAtMs <= this.now()) this.cursors.delete(cursor);
    if (request.type === 'search.cancel') {
      const active = this.running.get(request.requestId);
      if (active !== undefined) active.isCancelled = true;
      for (const [cursor, context] of this.cursors)
        if (context.requestId === request.requestId) this.cursors.delete(cursor);
      this.reply(request.requestId, 'search.cancelled');
      return;
    }
    const previous = this.running.get(request.requestId);
    if (previous !== undefined) previous.isCancelled = true;
    const state = { isCancelled: false, scannedCount: 0, startedAt: this.now() };
    this.running.set(request.requestId, state);
    try {
      let context: SearchContext;
      if (request.type === 'search.start') {
        // 新しい検索では古い結果参照と進行中の別検索を失効させる。
        this.cursors.clear();
        for (const [id, active] of this.running)
          if (id !== request.requestId) active.isCancelled = true;
        const parsed = request.payload.structuredQuery
          ? parseStructuredQuery(request.payload.structuredQuery)
          : parseSearchQuery(request.payload.text);
        if (!parsed.ok) {
          this.reply(request.requestId, 'search.failed', parsed.error);
          return;
        }
        const expandRomaji =
          request.payload.romaji === true &&
          hasRomajiTerms(parsed.value, request.payload.mode, request.payload.filters.targetFields);
        const usesContacts =
          request.payload.useContacts &&
          parsed.value.terms.some(
            (term) =>
              termSearchesField(term, 'from', request.payload.filters.targetFields) ||
              termSearchesField(term, 'to', request.payload.filters.targetFields),
          );
        const snapshot = await this.reader.readMeta();
        const aliases = (await this.reader.readAliases?.()) ?? [];
        const contacts = usesContacts ? await this.reader.readContacts() : [];
        context = {
          headers: prepareHeaderMatches(
            parsed.value,
            request.payload.mode,
            contacts,
            request.payload.filters.targetFields,
            expandRomaji,
            aliases,
          ),
          requestId: request.requestId,
          payload: { ...request.payload, romaji: expandRomaji },
          query: parsed.value,
          snapshot,
          usesContacts,
          aliases,
          contacts,
          pageIndex: 0,
          total: null,
          expiresAtMs: this.now() + SEARCH_CONTEXT_TTL_MS,
          resultCache: null,
          cacheOverflow: false,
        };
      } else {
        const saved = this.cursors.get(request.cursor);
        if (saved === undefined || saved.requestId !== request.requestId) {
          this.reply(request.requestId, 'search.failed', { code: 'cursor_expired' });
          return;
        }
        const pageIndex = request.type === 'search.goto' ? request.pageIndex : saved.pageIndex + 1;
        const size = saved.payload.pageSize ?? SEARCH_PAGE_SIZE;
        if (saved.total === null || pageIndex > Math.max(0, Math.ceil(saved.total / size) - 1)) {
          this.reply(request.requestId, 'search.failed', { code: 'invalid_request' });
          return;
        }
        const order =
          request.type === 'search.goto'
            ? (request.sortOrder ?? saved.payload.sortOrder)
            : saved.payload.sortOrder;
        const includeSnippets =
          (request.type === 'search.goto' ? request.includeSnippets : undefined) ??
          saved.payload.includeSnippets ??
          true;
        const changePresentation = includeSnippets !== saved.payload.includeSnippets;
        // Readers without hydration cache rendered hits. Rebuild these on a format change.
        const rankChanged =
          order !== saved.payload.sortOrder &&
          (order === 'relevance' || saved.payload.groupThreads);
        const cache =
          rankChanged || (changePresentation && !this.reader.getDocuments)
            ? null
            : saved.resultCache;
        const resultCache =
          order !== saved.payload.sortOrder && cache
            ? [...cache].sort((a, b) => compareSearchHits(a, b, order))
            : cache;
        if (order !== saved.payload.sortOrder) this.cursors.clear();
        context = {
          ...saved,
          pageIndex,
          payload: { ...saved.payload, sortOrder: order ?? 'desc', includeSnippets },
          resultCache,
        };
      }
      await performanceRecorder.measure(
        context.resultCache === null ? 'search.scan' : 'search.page',
        () =>
          withReadingDictionary((retry) => {
            if (retry) state.scannedCount = 0;
            return this.search(context, state, !retry && request.type === 'search.start');
          }),
        () => state.scannedCount,
      );
    } catch (error) {
      if (!state.isCancelled) {
        if (error instanceof Error && error.message === 'stale_snapshot') {
          for (const [cursor, context] of this.cursors)
            if (context.requestId === request.requestId) this.cursors.delete(cursor);
          this.reply(request.requestId, 'search.stale');
        } else {
          const code =
            error instanceof Error && error.message === 'reading_dictionary_unavailable'
              ? 'reading_dictionary_unavailable'
              : 'search_failed';
          this.reply(request.requestId, 'search.failed', { code });
        }
      }
    } finally {
      if (this.running.get(request.requestId) === state) this.running.delete(request.requestId);
    }
  }
  private summarize(
    stored: StoredDocument,
    folderNames: ReadonlyMap<string, string>,
    context: SearchContext,
  ) {
    return {
      ...this.headerSummary(stored.document, folderNames),
      ...recipientPresentation(stored, context.payload.mode, context.headers),
    };
  }
  private headerSummary(document: DocumentRecord, folderNames: ReadonlyMap<string, string>) {
    return {
      docId: document.docId,
      isRead: document.isRead,
      isFlagged: document.isFlagged,
      hasAttachments: document.hasAttachments,
      subject: document.subject,
      sentAtMs: document.sentAtMs,
      fromText: document.fromValues.map((box) => box.headerText).join(', '),
      recipientAddresses: [
        ...new Set(document.toValues.flatMap((box) => (box.address ? [box.address] : []))),
      ],
      senderAddresses: [
        ...new Set(document.fromValues.flatMap((box) => (box.address ? [box.address] : []))),
      ],
      folderName: folderNames.get(document.folderKey) ?? '',
      snippet: '',
    };
  }
  private makeHit(
    stored: StoredDocument,
    folderNames: ReadonlyMap<string, string>,
    context: SearchContext,
    includeSnippets = context.payload.includeSnippets ?? true,
  ): SearchHit {
    const summary = this.summarize(stored, folderNames, context);
    const fromText = summary.fromText;
    return {
      ...summary,
      ...createResultPresentation(
        stored,
        context.query,
        context.payload.mode,
        fromText,
        context.contacts,
        context.payload.filters.targetFields,
        context.payload.romaji,
        includeSnippets,
        context.aliases,
        context.payload.filters,
        context.headers,
        summary,
        context.payload.groupThreads,
      ),
    };
  }
  private hydrateRefs(
    refs: readonly ResultRef[],
    folderNames: ReadonlyMap<string, string>,
    context: SearchContext,
    threadFolders?: ReadonlySet<string>,
    cancelled: () => boolean = () => false,
    allGroups: readonly ResultRef[] = refs,
  ): Promise<readonly SearchHit[]> {
    return hydrateResultRefs(
      {
        reader: this.reader,
        groupedMatchIds: this.groupedMatchIds,
        makeHit: (stored, names, ctx, includeSnippets) =>
          this.makeHit(stored, names, ctx, includeSnippets),
        headerSummary: (doc, names) => this.headerSummary(doc, names),
      },
      refs,
      folderNames,
      context,
      threadFolders,
      cancelled,
      allGroups,
    );
  }
  private async search(
    context: SearchContext,
    state: { isCancelled: boolean; scannedCount: number; startedAt: number },
    freshSnapshot = false,
  ): Promise<void> {
    const { requestId, payload, query, snapshot } = context;
    if (state.isCancelled || this.isDisposed) return;
    if (
      !freshSnapshot &&
      !sameSnapshot(snapshot, await this.reader.readMeta(), context.usesContacts)
    )
      throw new Error('stale_snapshot');
    const scope = await this.reader.readScope();
    const selected = new Set(
      scope.filter((folder) => folder.isSelected).map((folder) => folder.folderKey),
    );
    const threadFolders = payload.groupThreads
      ? new Set(
          payload.filters.folderKeys.length
            ? payload.filters.folderKeys.filter((key) => selected.has(key))
            : selected,
        )
      : undefined;
    const cancelled = () => state.isCancelled || this.isDisposed;
    const folderNames = new Map(
      scope.map((folder) => [
        folder.folderKey,
        folder.accountName + ' / ' + formatFolderDisplayName(folder),
      ]),
    );
    const contacts = context.contacts;
    const size = payload.pageSize ?? SEARCH_PAGE_SIZE;
    const order = payload.sortOrder ?? 'desc';
    const offset = context.pageIndex * size;
    const finish = async (
      hits: readonly SearchHit[],
      total: number,
      resultCache: readonly ResultRef[] | null,
      mailTotal = context.mailTotal,
    ) => {
      if (state.isCancelled || this.isDisposed) return;
      const status = await this.reader.status(payload.filters.folderKeys);
      if (state.isCancelled || this.isDisposed) return;
      const latest = await this.reader.readMeta();
      if (!sameSnapshot(snapshot, latest, context.usesContacts)) throw new Error('stale_snapshot');
      if (state.isCancelled || this.isDisposed) return;
      const cursor = this.createToken();
      this.saveCursor(cursor, {
        ...context,
        expiresAtMs: this.now() + SEARCH_CONTEXT_TTL_MS,
        resultCache,
        cacheOverflow: resultCache === null,
        ...(mailTotal === undefined ? {} : { mailTotal }),
        total,
      });
      this.reply(requestId, 'search.page', {
        hits,
        ...(mailTotal === undefined ? {} : { mailTotal }),
        total,
        cursor,
        pageIndex: context.pageIndex,
        nextCursor: offset + size < total ? cursor : null,
        snapshotRevision: snapshot.revision,
        status: { ...status, revision: latest.revision },
      } satisfies SearchPage);
    };
    if (context.resultCache !== null) {
      const refs = context.resultCache.slice(offset, offset + size);
      state.scannedCount = refs.length;
      await finish(
        await this.hydrateRefs(
          refs,
          folderNames,
          context,
          threadFolders,
          cancelled,
          context.resultCache,
        ),
        context.resultCache.length,
        context.resultCache,
      );
      return;
    }
    const rankedValues = order === 'relevance' ? new RankedDocumentValues(payload.mode) : undefined;
    const matches = prepareContentMatcher(
      query,
      payload.mode,
      contacts,
      payload.filters.targetFields,
      payload.romaji,
      context.aliases,
      rankedValues,
      payload.filters,
    );
    const score =
      order === 'relevance'
        ? prepareRelevance(
            query,
            payload.mode,
            contacts,
            payload.filters.targetFields,
            payload.romaji,
            this.now(),
            context.aliases,
            rankedValues,
            payload.filters,
          )
        : null;
    const collectAll = !!payload.groupThreads || !!score;
    const refs: ResultRef[] = [];
    const orderedRefs = (withMembers: boolean): ResultRef[] => {
      if (!payload.groupThreads) return [...refs].sort((a, b) => compareSearchHits(a, b, order));
      return groupMatches(refs, order).map((group) => {
        const representative = group[0];
        return withMembers ? { ...representative, members: group.slice(1) } : representative;
      });
    };
    let total = 0;
    let cacheBytes = 0;
    let overflow = context.cacheOverflow;
    let lastPreview = -Infinity;
    let publishedCount = 0;
    const rankedPage: SearchHit[] = [];
    const rankedRefs: ResultRef[] = [];
    let rankedNeedsHydration = false;
    const canPreview = payload.preview && context.total === null;
    const previewAfter = state.startedAt + PREVIEW_DELAY_MS;
    let previewActive = true;
    let publishing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publishPreview = async () => {
      if (
        publishing ||
        publishedCount === total ||
        !previewActive ||
        state.isCancelled ||
        this.isDisposed
      )
        return;
      publishing = true;
      try {
        if (!sameSnapshot(snapshot, await this.reader.readMeta(), context.usesContacts)) return;
        if (!previewActive || state.isCancelled || this.isDisposed) return;
        const hits = collectAll
          ? await this.hydrateRefs(orderedRefs(false).slice(0, size), folderNames, context)
          : rankedNeedsHydration
            ? await this.hydrateRefs(rankedRefs, folderNames, context)
            : [...rankedPage];
        if (
          (collectAll || rankedNeedsHydration) &&
          !sameSnapshot(snapshot, await this.reader.readMeta(), context.usesContacts)
        )
          return;
        if (!previewActive || state.isCancelled || this.isDisposed) return;
        this.reply(requestId, 'search.preview', { hits, foundCount: total });
        publishedCount = total;
        lastPreview = this.now();
      } finally {
        publishing = false;
      }
    };
    let lastYield = -Infinity;
    let lastProgress = -Infinity;
    // Registered names are virtual header values, absent from the literal-text index.
    const candidateQuery = context.aliases.length
      ? {
          ...query,
          terms: query.terms.filter(
            (term) =>
              !matchingAliases(term, payload.mode, Boolean(payload.romaji), context.aliases).length,
          ),
        }
      : query;
    const batches = this.reader.iterateRanked(
      candidateQuery,
      payload.mode,
      payload.filters,
      selected,
      contacts,
      snapshot,
      () => state.isCancelled || this.isDisposed,
      order === 'asc' ? 'asc' : 'desc',
      payload.romaji,
      query,
    );
    try {
      for await (const batch of batches) {
        if (state.isCancelled || this.isDisposed) return;
        for (const stored of batch) {
          state.scannedCount++;
          if (!matches(stored)) continue;
          total++;
          if (!overflow || collectAll) {
            const ref: ResultRef = {
              ...(score ? { score: score(stored) } : {}),
              ...(payload.groupThreads ? threadRefFields(stored.document) : {}),
              docId: stored.document.docId,
              docNo: stored.document.docNo,
              version: stored.document.version,
              sentAtMs: stored.document.sentAtMs,
              hit: this.reader.getDocuments
                ? null
                : this.makeHit(
                    stored,
                    folderNames,
                    context,
                    payload.groupThreads || payload.includeSnippets !== false,
                  ),
            };
            if (!overflow) cacheBytes += refSize(ref);
            if (cacheBytes > RESULT_CACHE_LIMIT) {
              overflow = true;
              if (!collectAll) refs.length = 0;
            }
            if (!overflow || collectAll) refs.push(ref);
          }
          if (!collectAll && total > offset && rankedRefs.length < size) {
            const missingBody =
              payload.includeSnippets !== false &&
              stored.content.values.length === 0 &&
              (stored.bodyOmitted || stored.content.bodyState.kind === 'ready') &&
              Boolean(this.reader.getDocuments);
            rankedNeedsHydration ||= missingBody;
            rankedRefs.push({
              docId: stored.document.docId,
              docNo: stored.document.docNo,
              version: stored.document.version,
              sentAtMs: stored.document.sentAtMs,
              hit: missingBody ? null : this.makeHit(stored, folderNames, context),
            });
            if (!missingBody) rankedPage.push(this.makeHit(stored, folderNames, context));
          }
          if (canPreview) {
            const now = this.now();
            if (now >= previewAfter && (total === size || now - lastPreview >= 250)) {
              await publishPreview();
              if (state.isCancelled || this.isDisposed) return;
            } else if (total === 1 && now < previewAfter) {
              // One match may be followed by a long disk read before the next batch arrives.
              // Preview is advisory; the final read reports database errors to the UI.
              timer = setTimeout(() => {
                if (this.now() >= previewAfter) void publishPreview().catch(() => {});
              }, previewAfter - now);
            }
          }
        }
        const now = performance.now();
        const elapsed = this.now();
        if (
          canPreview &&
          total > publishedCount &&
          elapsed >= previewAfter &&
          elapsed - lastPreview >= 250
        ) {
          await publishPreview();
          if (state.isCancelled || this.isDisposed) return;
        }
        if (now - lastProgress >= 250) {
          this.reply(requestId, 'search.progress', { scannedCount: state.scannedCount });
          lastProgress = now;
        }
        if (now - lastYield >= 24) {
          await this.yieldControl();
          lastYield = performance.now();
        }
      }
      if (state.isCancelled || this.isDisposed) return;
      // Uncached pages are rescanned across live writes. A formerly populated page can disappear.
      if (context.pageIndex > 0 && offset >= total) throw new Error('stale_snapshot');
      previewActive = false;
      if (collectAll) {
        const ordered = orderedRefs(true);
        if (context.pageIndex > 0 && offset >= ordered.length) throw new Error('stale_snapshot');
        await finish(
          await this.hydrateRefs(
            ordered.slice(offset, offset + size),
            folderNames,
            context,
            threadFolders,
            cancelled,
            ordered,
          ),
          ordered.length,
          overflow ? null : ordered,
          payload.groupThreads ? total : undefined,
        );
      } else {
        const finalHits = rankedNeedsHydration
          ? await this.hydrateRefs(rankedRefs, folderNames, context, undefined, cancelled)
          : rankedPage;
        await finish(finalHits, total, overflow ? null : refs);
      }
    } finally {
      previewActive = false;
      clearTimeout(timer);
    }
  }
  private saveCursor(token: string, context: SearchContext): void {
    this.cursors.set(token, context);
    if (this.cursors.size > 64) {
      const oldest = this.cursors.keys().next().value;
      if (oldest !== undefined) this.cursors.delete(oldest);
    }
  }
  dispose(): void {
    this.isDisposed = true;
    for (const state of this.running.values()) state.isCancelled = true;
    this.running.clear();
    this.cursors.clear();
  }
}
