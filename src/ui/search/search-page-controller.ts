import { IndexFailurePopup } from './index-failure-popup';
import { PreviewPane } from './document-preview';
import { MessageOpener } from './message-opener';
import { SearchPagination } from './search-pagination';
import { SearchPrefetch } from './search-prefetch';
import type { SearchPageResponse } from './search-prefetch';
import { SyncStatusMonitor } from './sync-status-monitor';
import type { PageSize, SortOrder } from '../../domain/models';
import { SearchPlaces } from './search-places';
import { isSearchMode, isPageSize } from '../../domain/models';
import { SearchConditions } from './search-conditions';
import {
  errorMessage,
  formatSearchCoverage,
  isTypingTarget,
  localizePage,
  message,
  requireElement,
  runUiOperation,
} from '../shared/dom';
import { RuntimeFailure } from '../shared/runtime-client';
import type { RuntimeClient } from '../shared/runtime-client';
import { decodeInitialState } from '../shared/view-models';
import {
  renderResultRows,
  renderSearchForm,
  restoreFilterOption,
  selectedFolderKeys,
} from './search-view';
import { SearchWorkerClient } from './search-worker-client';
import type { IndexStatus, SearchHit } from '../shared/view-models';
import type { SearchInput, SearchResponse } from './search-worker-client';
import { performanceRecorder } from '../../diagnostics/performance-recorder';
import { provideSearchDiagnostics } from '../shared/search-diagnostics';

/** 入力・IME・現行検索の寿命を持つ。古い検索応答を結果一覧へ追加しない。 */
export class SearchPageController {
  private readonly listeners = new AbortController();
  private conditions: SearchConditions | null = null;
  private contentLevel: IndexStatus['contentLevel'];
  private idleSummary = '';
  private idle = false;
  private awaitingFirstRows = false;
  private excerptView = true;
  private requestedSnippets = true;
  private previewPane: PreviewPane | null = null;
  private readonly opener: MessageOpener;
  private displayedHits: readonly SearchHit[] = [];
  private silentRefresh = false;
  private queuedPage: { index: number; keepPosition: boolean } | null = null;
  private pageSize: PageSize = 50;
  private sortOrder: SortOrder = 'desc';
  private readonly places: SearchPlaces;
  private readonly groupCheck: HTMLInputElement;
  private readonly sortSelect: HTMLSelectElement;
  private worker: SearchWorkerClient | null = null;
  private promotedPending = false;
  private validating: SearchPageResponse | null = null;
  private readonly prefetch: SearchPrefetch;
  private readonly syncMonitor: SyncStatusMonitor;
  private statusRequest = 0;
  private indexInvalidated = false;
  private knownRevision: number | undefined;
  private knownGeneration: number | undefined;
  private draftChanged = false;
  private activeInput: SearchInput | null = null;
  // The last page stays interactive until the replacement's first rows arrive.
  private displayedInput: SearchInput | null = null;
  private requestId: string | null = null;
  private resultRevision: number | null = null;
  private cursorRetries = 0;
  private staleRetries = 0;
  private targetPage = 0;
  private recovering = false;
  private compositionLatchTimer: ReturnType<typeof setTimeout> | null = null;
  private isComposing = false;
  private hasCompositionEnterLatch = false;
  private isDisposed = false;
  private canUseContacts = false;
  private displayedCount = 0;
  private scopeSignature = '';
  private readonly query: HTMLInputElement;
  private readonly form: HTMLFormElement;
  private readonly folderSelect: HTMLSelectElement;
  private readonly modeSelect: HTMLSelectElement;
  private readonly readSelect: HTMLSelectElement;
  private readonly flaggedSelect: HTMLSelectElement;
  private readonly attachmentSelect: HTMLSelectElement;
  private readonly romajiCheck: HTMLInputElement;
  private readonly contactsCheck: HTMLInputElement;
  private readonly notice: HTMLElement;
  private readonly results: HTMLElement;
  private readonly pagination: SearchPagination;

  private readonly failurePopup: IndexFailurePopup;

  constructor(
    private readonly document: Document,
    private readonly runtime: RuntimeClient,
    private readonly workerFactory: () => Worker,
  ) {
    this.failurePopup = new IndexFailurePopup(document, this.listeners.signal);
    this.query = requireElement(document, 'query', HTMLInputElement);
    this.form = requireElement(document, 'search-form', HTMLFormElement);
    this.folderSelect = requireElement(document, 'filter-folder', HTMLSelectElement);
    this.modeSelect = requireElement(document, 'search-mode', HTMLSelectElement);
    this.readSelect = requireElement(document, 'filter-read', HTMLSelectElement);
    this.flaggedSelect = requireElement(document, 'filter-flagged', HTMLSelectElement);
    this.attachmentSelect = requireElement(document, 'filter-attachment', HTMLSelectElement);
    this.romajiCheck = requireElement(document, 'use-romaji', HTMLInputElement);
    this.contactsCheck = requireElement(document, 'use-contacts', HTMLInputElement);
    this.notice = requireElement(document, 'notice', HTMLElement);
    this.results = requireElement(document, 'results', HTMLElement);
    this.pagination = new SearchPagination(document, this.results);
    this.groupCheck = requireElement(document, 'group-threads', HTMLInputElement);
    this.sortSelect = requireElement(document, 'result-sort', HTMLSelectElement);
    this.places = new SearchPlaces(document, () => this.search(), this.listeners.signal);
    this.opener = new MessageOpener(
      document,
      runtime,
      this.notice,
      this.results,
      (error) => this.showError(error),
      this.listeners.signal,
    );
    this.prefetch = new SearchPrefetch(workerFactory, (response) => this.routeResponse(response));
    this.syncMonitor = new SyncStatusMonitor(document);
  }

  async mount(): Promise<void> {
    const launchFolder = new URLSearchParams(this.document.location.hash.slice(1)).get('folder');
    this.bindSearchInput();
    if (launchFolder !== null) this.query.focus();
    localizePage(this.document);
    const initial = await this.runtime.request('app.initialize', {}, decodeInitialState);
    if (this.isDisposed) return;
    this.knownRevision = initial.status.revision;
    this.knownGeneration = initial.status.generation;
    this.failurePopup.update(initial.status);
    this.syncMonitor.showSyncNotice(initial.status);
    this.contentLevel = initial.status.contentLevel;
    this.places.setContentLevel(this.contentLevel);
    this.pageSize = initial.settings.pageSize;
    this.modeSelect.value = initial.settings.mode;
    this.setContactsEnabled(initial.settings.useContacts);
    renderSearchForm(this.folderSelect, initial.scope);
    this.scopeSignature = JSON.stringify(initial.scope);

    this.worker = new SearchWorkerClient(this.workerFactory(), (response) =>
      this.routeResponse(response),
    );
    this.idleSummary = this.summary(initial.scope);
    this.conditions = new SearchConditions(
      this.document,
      (showAll) => this.search(showAll),
      this.listeners.signal,
      this.places,
      initial.settings,
    );
    const pane = requireElement(this.document, 'result-pane', HTMLElement);
    const controls = this.form.querySelectorAll<HTMLInputElement>('input[name="result-view"]');
    const storage = this.document.defaultView?.localStorage;
    const savedSort = storage?.getItem('thunder-ja-search.sort-order');
    this.sortOrder = savedSort === 'asc' || savedSort === 'relevance' ? savedSort : 'desc';
    this.groupCheck.checked = storage?.getItem('thunder-ja-search.group-threads') !== 'false';
    this.groupCheck.addEventListener(
      'change',
      () => {
        storage?.setItem('thunder-ja-search.group-threads', String(this.groupCheck.checked));
        this.search(!this.idle);
      },
      { signal: this.listeners.signal },
    );
    this.syncSortControls();
    const view = storage?.getItem('thunder-ja-search.result-view') === 'list' ? 'list' : 'excerpt';
    pane.dataset.view = view;
    this.excerptView = view === 'excerpt';
    for (const radio of controls) {
      radio.checked = radio.value === view;
      radio.addEventListener(
        'change',
        () => {
          if (!radio.checked) return;
          pane.dataset.view = radio.value;
          storage?.setItem('thunder-ja-search.result-view', radio.value);
          this.excerptView = radio.value === 'excerpt';
          this.refreshExcerpt();
        },
        { signal: this.listeners.signal },
      );
    }
    provideSearchDiagnostics(
      async () => ({
        ui: performanceRecorder.snapshot(),
        worker: (await this.worker?.readDiagnostics().catch(() => null)) ?? null,
      }),
      this.listeners.signal,
    );
    this.previewPane = new PreviewPane(
      this.document,
      this.results,
      (id) =>
        this.worker?.previewDocument(
          id,
          this.displayedInput?.text ?? '',
          this.displayedInput?.mode ?? 'normalized',
          this.displayedInput?.filters.targetFields,
          this.displayedInput?.structuredQuery,
          this.displayedInput?.filters,
          this.displayedInput?.romaji,
          this.displayedInput?.useContacts,
        ) ?? Promise.resolve(null),
      (id) => runUiOperation(this.opener.open(id), (error) => this.showError(error)),
      this.listeners.signal,
    );
    if (typeof BroadcastChannel !== 'undefined') {
      const updates = new BroadcastChannel('thunder-ja-search.custom-aliases');
      updates.onmessage = () => {
        this.prefetch.discard();
        if (!this.isComposing && !this.draftChanged) this.search(!this.idle, this.idle);
      };
      const invalidation = new BroadcastChannel('thunder-ja-search.index-invalidation');
      invalidation.onmessage = () => {
        this.indexInvalidated = true;
        this.cancelRequest();
        this.pagination.finishLoading();
        this.clearResults();
        runUiOperation(this.refreshStatus(), (error) => this.showError(error));
      };
      this.listeners.signal.addEventListener(
        'abort',
        () => {
          updates.close();
          invalidation.close();
        },
        { once: true },
      );
    }
    this.bindEvents();
    requireElement(this.document, 'search-button', HTMLButtonElement).disabled = false;
    if (launchFolder !== null) {
      const inScope = initial.scope.some(
        (folder) => folder.isSelected && folder.folderKey === launchFolder,
      );
      this.folderSelect.value = inScope ? launchFolder : '';
      const fallback = requireElement(this.document, 'folder-launch-notice', HTMLElement);
      if (!inScope && initial.scope.some((folder) => folder.isSelected)) {
        fallback.textContent = launchFolder
          ? message('launchOutsideScope')
          : message('launchUnavailable');
        fallback.hidden = false;
      }
      this.document.defaultView?.history.replaceState(null, '', this.document.location.pathname);
    }
    if (initial.scope.some((folder) => folder.isSelected)) this.query.focus();
    else requireElement(this.document, 'setup-link', HTMLAnchorElement).focus();
    this.search(false, launchFolder !== null || !!this.query.value.trim());
    if (!this.isComposing && this.query.value.trim()) {
      this.draftChanged = true;
      this.queueSearch();
    }
    this.scheduleStatusPoll(initial.status.isRunning);
  }

  private bindSearchInput(): void {
    const options = { signal: this.listeners.signal };
    this.form.addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        if (!this.isComposing && !this.hasCompositionEnterLatch) {
          this.conditions?.confirmInput();
          this.search(false, false, true);
        }
      },
      options,
    );
    this.query.addEventListener(
      'compositionstart',
      () => {
        this.isComposing = true;
        if (this.results.getAttribute('aria-busy') === 'true') {
          this.interruptSearch();
        }
        this.draftChanged = true;
        this.prefetch.discard();
      },
      options,
    );
    this.query.addEventListener(
      'compositionend',
      () => {
        this.isComposing = false;
        this.hasCompositionEnterLatch = true;
        if (this.compositionLatchTimer !== null) clearTimeout(this.compositionLatchTimer);
        this.compositionLatchTimer = setTimeout(() => {
          this.hasCompositionEnterLatch = false;
        }, 220);
        this.queueSearch();
      },
      options,
    );
  }

  private bindEvents(): void {
    const options = { signal: this.listeners.signal };
    const filtersToggle = requireElement(this.document, 'toggle-filters', HTMLButtonElement);
    const view = this.document.defaultView;
    let sidebarChosen = false;
    const applySidebarDefault = () => {
      if (!sidebarChosen)
        filtersToggle.setAttribute('aria-expanded', String((view?.innerWidth ?? 0) >= 1280));
    };
    applySidebarDefault();
    view
      ?.matchMedia('(min-width: 1280px)')
      .addEventListener('change', applySidebarDefault, options);
    filtersToggle.addEventListener(
      'click',
      () => {
        sidebarChosen = true;
        filtersToggle.setAttribute(
          'aria-expanded',
          String(filtersToggle.getAttribute('aria-expanded') !== 'true'),
        );
      },
      options,
    );
    this.sortSelect.addEventListener(
      'change',
      () =>
        this.setSortOrder(
          this.sortSelect.value === 'relevance'
            ? 'relevance'
            : this.sortSelect.value === 'asc'
              ? 'asc'
              : 'desc',
        ),
      options,
    );
    requireElement(this.document, 'toggle-sort', HTMLButtonElement).addEventListener(
      'click',
      () => this.setSortOrder(this.sortOrder === 'asc' ? 'desc' : 'asc'),
      options,
    );
    this.document.defaultView?.addEventListener(
      'storage',
      (event) => {
        if (event.key !== 'thunder-ja-search:page-size') return;
        const size = Number(event.newValue);
        if (!isPageSize(size) || size === this.pageSize) return;
        this.pageSize = size;
        this.search(!this.idle);
      },
      options,
    );
    this.pagination.bind((index) => this.gotoPage(index), this.listeners.signal);
    requireElement(this.document, 'widen-scope', HTMLButtonElement).addEventListener(
      'click',
      () => this.conditions?.refine('all-folders', ''),
      options,
    );
    requireElement(this.document, 'retry-kana', HTMLButtonElement).addEventListener(
      'click',
      () => {
        this.modeSelect.value = 'kana';
        this.query.focus();
        this.search();
      },
      options,
    );
    for (const dialog of this.document.querySelectorAll('dialog')) {
      dialog.addEventListener(
        'keydown',
        (event) => {
          if (event.key !== 'Escape' || !this.canActivate(event)) return;
          event.preventDefault();
          event.stopPropagation();
          dialog.close();
        },
        options,
      );
    }
    this.document.addEventListener(
      'keydown',
      (event) => {
        const selectQuery =
          event.key.toLowerCase() === 'k' &&
          (this.document.defaultView?.navigator.platform.startsWith('Mac')
            ? event.metaKey && !event.ctrlKey
            : event.ctrlKey && !event.metaKey);
        const focusQuery =
          event.key === '/' && !event.ctrlKey && !event.metaKey && !isTypingTarget(event.target);
        if (
          (!selectQuery && !focusQuery) ||
          event.altKey ||
          event.shiftKey ||
          event.defaultPrevented ||
          !this.canActivate(event) ||
          this.document.querySelector('dialog[open], #document-preview[aria-modal="true"]')
        )
          return;
        event.preventDefault();
        this.document
          .querySelector<HTMLElement>('.related-trigger[aria-expanded="true"] + .related-panel')
          ?.hidePopover();
        this.query.focus();
        if (selectQuery) this.query.select();
      },
      options,
    );
    const focusFirst = () => this.results.querySelector<HTMLElement>('.result-open')?.focus();
    requireElement(this.document, 'first-result', HTMLButtonElement).addEventListener(
      'click',
      focusFirst,
      options,
    );
    this.results.addEventListener(
      'keydown',
      (event) => {
        if (
          event.key === 'Escape' &&
          this.canActivate(event) &&
          event.target instanceof HTMLElement &&
          !event.target.closest('select,details[open]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          this.query.focus();
        }
      },
      options,
    );
    this.query.addEventListener(
      'keydown',
      (event) => {
        if (
          event.key === 'ArrowDown' &&
          !event.defaultPrevented &&
          requireElement(this.document, 'query-suggestions', HTMLElement).hidden &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          this.canActivate(event) &&
          this.results.querySelector('.result-open')
        ) {
          event.preventDefault();
          focusFirst();
        }
        if (event.key === 'Enter' && !this.canActivate(event)) event.preventDefault();
      },
      options,
    );
    this.query.addEventListener(
      'keyup',
      (event) => {
        if (event.key === 'Enter') this.hasCompositionEnterLatch = false;
      },
      options,
    );
    this.query.addEventListener(
      'input',
      () => {
        this.draftChanged = true;
        if (this.results.getAttribute('aria-busy') === 'true') {
          this.interruptSearch();
        }
        this.syncClear();
        this.prefetch.discard();
        if (!this.isComposing) this.queueSearch();
      },
      options,
    );
    for (const element of [
      this.folderSelect,
      this.modeSelect,
      this.readSelect,
      this.flaggedSelect,
      this.attachmentSelect,
      this.contactsCheck,
      this.romajiCheck,
      requireElement(this.document, 'exclude-quotes', HTMLInputElement),
      requireElement(this.document, 'exclude-signatures', HTMLInputElement),
    ]) {
      element.addEventListener('change', () => this.search(), options);
    }
    requireElement(this.document, 'clear-filters', HTMLButtonElement).addEventListener(
      'click',
      () => {
        for (const select of [
          this.folderSelect,
          this.readSelect,
          this.flaggedSelect,
          this.attachmentSelect,
        ])
          select.value = '';
        this.places.restore(undefined);
        this.search();
      },
      options,
    );
    requireElement(this.document, 'clear-query', HTMLButtonElement).addEventListener(
      'click',
      () => {
        this.conditions?.clearQuery();
        this.search();
        this.query.focus();
      },
      options,
    );
    this.pagination.cancelButton.addEventListener(
      'click',
      () => {
        this.interruptSearch();
        this.notice.textContent = '';
        this.query.focus();
      },
      options,
    );
  }

  private canActivate(event: KeyboardEvent): boolean {
    return (
      !this.isComposing &&
      !event.isComposing &&
      event.keyCode !== 229 &&
      !this.hasCompositionEnterLatch
    );
  }

  private syncClear(): void {
    requireElement(this.document, 'clear-query', HTMLButtonElement).hidden = !this.conditions?.text;
  }

  private queueSearch(): void {
    this.syncClear();
    this.prefetch.schedule(() => {
      const draft = this.conditions?.prepareDraft();
      if (!this.conditions?.text.trim() || !draft?.parsed.ok || this.isComposing) return null;
      const sort =
        this.sortOrder === 'relevance' && !draft.parsed.value.terms.some((t) => !t.excluded)
          ? 'desc'
          : this.sortOrder;
      return {
        input: this.searchInput(draft.structured, sort),
        scopeSignature: this.scopeSignature,
      };
    });
  }

  private routeResponse(response: SearchResponse): void {
    if (this.prefetch.acceptResponse(response)) return;
    this.handleResponse(response);
  }

  private interruptSearch(): void {
    this.cancelRequest();
    this.pagination.finishLoading();
    this.clearResultActions();
    this.pagination.showPrevious(this.displayedCount);
  }

  private cancelRequest(): void {
    this.prefetch.clearTimer();
    this.pagination.cancelDelay();
    this.validating = null;
    this.promotedPending = false;
    this.requestId = null;
    this.silentRefresh = false;
    this.queuedPage = null;
    this.targetPage = this.cursorRetries = this.staleRetries = 0;
    this.recovering = false;
    this.worker?.cancel();
    this.pagination.cancelPage();
    this.awaitingFirstRows = false;
  }

  private clearResultActions(): void {
    requireElement(this.document, 'coverage-settings', HTMLAnchorElement).hidden = true;
    requireElement(this.document, 'retry-kana', HTMLButtonElement).hidden = true;
    requireElement(this.document, 'widen-scope', HTMLButtonElement).hidden = true;
    this.pagination.hide();
  }

  private clearResults(): void {
    this.previewPane?.reset();
    this.opener.reset();
    this.prefetch.discard();
    this.results.replaceChildren();
    this.displayedHits = [];
    this.displayedCount = 0;
    this.displayedInput = null;
    this.pagination.clear();
    this.clearResultActions();
    requireElement(this.document, 'search-coverage', HTMLElement).textContent = '';
    requireElement(this.document, 'first-result', HTMLButtonElement).disabled = true;
  }

  private summary(scope: readonly { isSelected: boolean }[]): string {
    const n = scope.filter((f) => f.isSelected).length;
    requireElement(this.document, 'setup-link', HTMLAnchorElement).hidden = n > 0;
    requireElement(this.document, 'setup-help', HTMLElement).hidden = n > 0;
    return n ? '' : message('scopeEmpty');
  }

  private search(showAll = false, awaitingShortcutInput = false, remember = false): void {
    if (this.isDisposed || this.isComposing || this.worker === null) return;
    this.cancelRequest();
    this.draftChanged = false;
    this.pagination.finishLoading();
    this.resultRevision = null;
    this.query.removeAttribute('aria-invalid');
    for (const id of ['exclude-quotes', 'exclude-signatures'])
      requireElement(this.document, id, HTMLInputElement).disabled =
        this.modeSelect.value === 'literal';
    this.romajiCheck.disabled = this.modeSelect.value === 'literal';
    const romajiTip = message(this.romajiCheck.disabled ? 'romajiDisabled' : 'romajiExample');
    this.romajiCheck.title = romajiTip;
    this.romajiCheck.labels?.forEach((label) => {
      label.title = romajiTip;
    });
    const conditions = this.conditions?.render();
    if (!conditions) return;
    this.syncClear();
    if (!awaitingShortcutInput && this.folderSelect.value) {
      requireElement(this.document, 'folder-launch-notice', HTMLElement).hidden = true;
    }
    this.idle =
      awaitingShortcutInput ||
      (!showAll &&
        !this.conditions?.text.trim() &&
        ![this.folderSelect, this.readSelect, this.flaggedSelect, this.attachmentSelect].some(
          (s) => s.value,
        ));
    this.conditions?.setIdle(
      this.idle && requireElement(this.document, 'setup-link', HTMLAnchorElement).hidden,
    );
    const { parsed, terms } = conditions;
    const positiveTerms = parsed.ok && parsed.value.terms.some((term) => !term.excluded);
    const relevance = this.sortSelect.querySelector<HTMLOptionElement>('option[value="relevance"]');
    if (relevance) relevance.disabled = !positiveTerms;
    this.sortSelect.title = positiveTerms ? '' : message('relevanceNeedsTerms');
    this.syncSortControls();
    if (this.idle || !parsed.ok) {
      this.prefetch.discard();
      this.clearResults();
    }
    const heading = requireElement(this.document, 'result-heading', HTMLElement);
    heading.textContent = this.idle
      ? message('resultHeading')
      : terms
        ? message('queryResultsTitle', terms)
        : message('filterResultsTitle');
    heading.title = heading.textContent;
    if (this.idle) {
      this.notice.textContent = this.idleSummary;
      return;
    }
    if (!parsed.ok) {
      this.query.setAttribute('aria-invalid', 'true');
      const { startUtf16, endUtf16, reason } = parsed.error;
      const excerpt = this.query.value.slice(startUtf16, Math.min(startUtf16 + 50, endUtf16));
      const keys = {
        length: 'errorQueryLength',
        terms: 'errorQueryTerms',
        quote: 'queryUnclosedQuote',
        escape: 'queryBadEscape',
        value: 'queryMissingValue',
        subject: 'queryBadSubjectState',
        period: 'queryBadPeriod',
        date: 'queryBadDate',
      } as const;
      this.notice.textContent = message('queryErrorAt', [
        excerpt + (endUtf16 - startUtf16 > 50 ? '…' : ''),
        message(keys[reason]),
      ]);
      return;
    }
    if (remember && this.conditions?.text.trim()) this.conditions.remember(this.conditions.text);
    this.awaitingFirstRows = true;
    this.clearResultActions();
    this.notice.textContent = '';
    this.pagination.showPrevious(this.displayedCount);
    this.pagination.startLoading(message('searchLoading'), this.displayedCount);
    this.startWorkerSearch();
  }

  private startWorkerSearch(): void {
    if (!this.worker) return;
    this.requestedSnippets = this.excerptView;
    const input = this.searchInput(this.conditions?.currentStructured, this.effectiveSort());
    this.activeInput = input;
    if (!this.silentRefresh) {
      const promoted = this.prefetch.tryPromote(
        input,
        this.scopeSignature,
        this.knownRevision,
        this.worker,
      );
      if (promoted) {
        this.worker = promoted.worker;
        this.requestId = promoted.requestId;
        this.promotedPending = !promoted.page;
        if (promoted.page) {
          this.validating = promoted.page;
          this.worker.validatePage(promoted.page.page.cursor);
        }
        return;
      }
    } else {
      this.prefetch.discard();
    }
    this.requestId = this.worker.start(input, !this.silentRefresh);
  }

  private searchInput(
    structured: SearchInput['structuredQuery'] | null,
    sortOrder: SortOrder,
  ): SearchInput {
    return {
      includeSnippets: this.excerptView,
      text: this.conditions?.text ?? this.query.value,
      ...(structured ? { structuredQuery: structured } : {}),
      mode: isSearchMode(this.modeSelect.value) ? this.modeSelect.value : 'normalized',
      pageSize: this.pageSize,
      groupThreads: this.groupCheck.checked,
      sortOrder,
      filters: {
        ...(requireElement(this.document, 'exclude-quotes', HTMLInputElement).checked
          ? { excludeQuotes: true }
          : {}),
        ...(requireElement(this.document, 'exclude-signatures', HTMLInputElement).checked
          ? { excludeSignatures: true }
          : {}),
        ...(this.places.fields ? { targetFields: this.places.fields } : {}),
        folderKeys: selectedFolderKeys(this.folderSelect),
        fromInclusiveMs: null,
        toExclusiveMs: null,
        isRead: this.booleanFilter(this.readSelect.value),
        isFlagged: this.booleanFilter(this.flaggedSelect.value),
        hasAttachments: this.booleanFilter(this.attachmentSelect.value),
      },
      ...(this.romajiCheck.checked && !this.romajiCheck.disabled ? { romaji: true } : {}),
      useContacts: this.canUseContacts && this.contactsCheck.checked,
    };
  }

  private effectiveSort(): SortOrder {
    return this.sortOrder === 'relevance' &&
      this.sortSelect.querySelector<HTMLOptionElement>('option[value="relevance"]')?.disabled
      ? 'desc'
      : this.sortOrder;
  }
  private syncSortControls(): void {
    const order = this.effectiveSort();
    const ascending = order === 'asc';
    this.sortSelect.value = order;
    requireElement(this.document, 'date-column', HTMLElement).setAttribute(
      'aria-sort',
      order === 'relevance' ? 'none' : ascending ? 'ascending' : 'descending',
    );
    const button = requireElement(this.document, 'toggle-sort', HTMLButtonElement);
    button.textContent =
      order === 'relevance'
        ? message('dateLabel')
        : ascending
          ? message('sortDateAsc')
          : message('sortDateDesc');
    button.setAttribute(
      'aria-label',
      ascending ? message('sortDateDescAction') : message('sortDateAscAction'),
    );
  }

  private setSortOrder(order: SortOrder): void {
    if (order === this.sortOrder) return;
    this.sortOrder = order;
    this.document.defaultView?.localStorage.setItem('thunder-ja-search.sort-order', order);
    this.syncSortControls();
    if (this.pagination.hasCursor && !this.pagination.pagePending) this.gotoPage(0);
    else this.search(!this.idle);
  }

  private gotoPage(index: number, keepPosition = false, continuing = false): void {
    if (this.silentRefresh) {
      // The previous Worker cursor expired when the refresh began. Use the new
      // cursor as soon as it arrives, without repainting the old page first.
      this.queuedPage = { index, keepPosition };
      return;
    }
    const cursor = this.pagination.beginPage(
      index,
      this.pageSize,
      this.displayedCount,
      keepPosition,
    );
    if (!cursor) return;
    if (!continuing) this.cursorRetries = this.staleRetries = 0;
    this.targetPage = index;
    if (this.requestedSnippets !== this.excerptView) this.displayedHits = [];
    this.requestedSnippets = this.excerptView;
    this.worker?.gotoPage(cursor, index, this.effectiveSort(), this.excerptView);
  }

  private refreshExcerpt(): void {
    if (this.excerptView && !this.requestedSnippets && this.displayedCount)
      this.gotoPage(this.pagination.currentPage, true);
  }

  private booleanFilter(value: string): boolean | null {
    return value === 'true' ? true : value === 'false' ? false : null;
  }

  private handleResponse(response: SearchResponse): void {
    if (this.isDisposed || response.requestId !== this.requestId) return;
    if (this.promotedPending && response.type === 'search.page') {
      this.promotedPending = false;
      if (
        response.page.status.revision !== undefined &&
        response.page.snapshotRevision !== response.page.status.revision
      ) {
        this.startWorkerSearch();
        return;
      }
    }
    if (response.type === 'search.validated') {
      const page = this.validating;
      this.validating = null;
      if (!page) return;
      if (response.valid) this.handleResponse(page);
      else this.startWorkerSearch();
      return;
    }
    if (response.type === 'search.progress') return;
    if (response.type === 'search.preview') {
      if (this.silentRefresh) return;
      this.displayHits(response.hits);
      this.pagination.preview(response.hits.length, response.foundCount, this.pageSize);
      return;
    }
    const expired = response.type === 'search.failed' && response.code === 'cursor_expired';
    const stale = response.type === 'search.stale';
    if ((expired || stale) && this.activeInput && this.worker) {
      const target = this.queuedPage?.index ?? this.targetPage;
      if (stale) this.clearResults();
      // 連続同期で検索中のスナップショットが更新され続けても、同じページの再取得を打ち切れるようにする。
      if (expired ? this.cursorRetries++ < 1 : this.staleRetries++ < 2) {
        this.pagination.cancelPage();
        this.silentRefresh = true;
        this.recovering = true;
        this.queuedPage = { index: target, keepPosition: this.queuedPage?.keepPosition ?? false };
        this.results.setAttribute('aria-busy', 'true');
        this.activeInput = {
          ...this.activeInput,
          sortOrder: this.effectiveSort(),
          includeSnippets: this.excerptView,
        };
        this.requestId = this.worker.start(this.activeInput, false);
        return;
      }
    }
    const recovering = this.recovering;
    this.recovering = false;
    const silent = this.silentRefresh;
    const queuedPage = this.queuedPage;
    this.silentRefresh = false;
    this.queuedPage = null;
    this.pagination.finishLoading();
    if (silent && response.type === 'search.page') {
      this.pagination.acceptCursor(response.page);
      const target = Math.min(
        queuedPage?.index ?? 0,
        Math.max(0, Math.ceil(response.page.total / this.pageSize) - 1),
      );
      if (queuedPage && (target > 0 || !recovering) && response.page.total > 0) {
        this.gotoPage(target, queuedPage.keepPosition, recovering);
        return;
      }
    }
    if (response.type === 'search.page') {
      // Do not replace a row under an open menu. Failures must still reach the user.
      if (silent && !recovering && this.hasOpenInteraction()) return;
      const page = response.page;
      const changedPage = this.pagination.pagePending;
      if (changedPage) this.previewPane?.reset();
      this.resultRevision = page.snapshotRevision;
      this.displayHits(page.hits, silent);

      const revisionChanged =
        this.resultRevision !== null &&
        page.status.revision !== undefined &&
        this.resultRevision !== page.status.revision;
      this.pagination.showPage(page, this.pageSize);
      this.refreshExcerpt();
      const status = page.status;
      this.syncMonitor.showSyncNotice(status);
      const terms = this.conditions?.currentQuery?.terms ?? [];
      const fields = this.places.fields;
      const hasUnqualified = terms.some((t) => t.field === null);
      const needsFiles =
        terms.some((t) => t.field === 'file') ||
        (hasUnqualified && (fields ? fields.includes('file') : status.contentLevel === 'files'));
      const needsBody =
        Boolean(this.attachmentSelect.value) ||
        terms.some((t) => t.field === 'body' || t.field === 'attachment' || t.field === 'file') ||
        (hasUnqualified &&
          (fields
            ? fields.some((f) => f === 'body' || f === 'attachment' || f === 'file')
            : status.contentLevel !== 'headers'));
      requireElement(this.document, 'search-coverage', HTMLElement).textContent =
        formatSearchCoverage(status, needsBody, needsFiles);
      requireElement(this.document, 'coverage-settings', HTMLAnchorElement).hidden = !(
        (needsBody && status.contentLevel === 'headers') ||
        (needsFiles && status.contentLevel === 'body')
      );
      this.notice.textContent = page.total === 0 ? message('noResults') : '';
      requireElement(this.document, 'retry-kana', HTMLButtonElement).hidden =
        page.total !== 0 ||
        this.modeSelect.value === 'kana' ||
        !terms.some((term) => !term.excluded && /[ぁ-ゖァ-ヶｦ-ﾟ]/u.test(term.text));
      requireElement(this.document, 'widen-scope', HTMLButtonElement).hidden =
        page.total !== 0 || !this.folderSelect.value;
      if (revisionChanged) this.refreshDuringInitialSync(status);
      return;
    }
    if (response.type === 'search.cancelled') {
      this.interruptSearch();
      this.notice.textContent = '';
      return;
    }
    // A failed search may have displayed either the previous page or partial hits.
    // Retire its request before clearing the selection and any pending preview.
    this.cancelRequest();
    this.resultRevision = null;
    this.clearResults();
    if (response.type === 'search.stale') this.notice.textContent = message('searchStale');
    else if (response.type === 'search.failed') this.showError(new RuntimeFailure(response.code));
  }

  private displayHits(hits: readonly SearchHit[], silent = false): void {
    if (this.awaitingFirstRows) {
      this.previewPane?.reset();
      // 別の検索なら同じメールでも一致箇所や状態が違う。新しい行が届いてから差し替える。
      this.displayedHits = [];
      this.clearResultActions();
      this.notice.textContent = '';
      requireElement(this.document, 'search-coverage', HTMLElement).textContent = '';
      requireElement(this.document, 'result-pane', HTMLElement).scrollTop = 0;
      this.awaitingFirstRows = false;
    }
    delete this.results.dataset.updating;
    // 途中集計のたびに先頭の一致行を作り直すと、フォーカスや開いたメニューが失われる。
    const focused = this.document.activeElement;
    const focusedId =
      silent && focused?.matches('.result-open')
        ? focused.closest<HTMLElement>('[data-doc-id]')?.dataset.docId
        : undefined;
    let common = 0;
    while (common < hits.length && common < this.displayedHits.length) {
      const prev = this.displayedHits[common],
        next = hits[common];
      if (!prev || !next || prev.docId !== next.docId) break;
      // A later snapshot can change the snippet or flags of an existing message.
      if (
        (silent || prev.threadMembers || next.threadMembers) &&
        JSON.stringify(prev) !== JSON.stringify(next)
      )
        break;
      common++;
    }
    while (this.results.children.length > common) this.results.lastElementChild?.remove();
    renderResultRows(
      this.results,
      hits.slice(common),
      (docId) => {
        this.previewPane?.activate(docId);
      },
      (event) => this.canActivate(event),
      (kind, value) => this.conditions?.refine(kind, value),
      this.conditions?.currentQuery?.terms ?? [],
      isSearchMode(this.modeSelect.value) ? this.modeSelect.value : 'normalized',
      this.opener.visited,
    );
    this.displayedHits = hits;
    this.displayedInput = this.activeInput;
    if (silent) {
      this.previewPane?.reconcileSelection(hits);
      if (focusedId && !focused?.isConnected) {
        const row = Array.from(this.results.querySelectorAll<HTMLElement>('[data-doc-id]')).find(
          (element) => element.dataset.docId === focusedId,
        );
        row?.querySelector<HTMLButtonElement>('.result-open')?.focus({ preventScroll: true });
      }
    }
    this.displayedCount = hits.length;
    requireElement(this.document, 'first-result', HTMLButtonElement).disabled =
      this.displayedCount === 0;
  }

  private scheduleStatusPoll(isRunning: boolean): void {
    if (this.isDisposed) return;
    this.syncMonitor.schedulePoll(
      isRunning,
      () => this.refreshStatus(),
      (error) => this.showError(error),
    );
  }

  private setContactsEnabled(enabled: boolean): void {
    if (this.canUseContacts !== enabled) this.contactsCheck.checked = enabled;
    this.canUseContacts = enabled;
    this.contactsCheck.disabled = !enabled;
    requireElement(this.document, 'contacts-option', HTMLLabelElement).hidden = !enabled;
  }

  private async refreshStatus(): Promise<void> {
    // The background checks the address-book permission when it reads the saved preference.
    const request = ++this.statusRequest;
    const initial = await this.runtime
      .request('app.initialize', { refreshFolders: false }, decodeInitialState)
      .catch((error: unknown) => {
        if (!this.isDisposed && request === this.statusRequest) {
          this.showError(error);
          this.scheduleStatusPoll(false);
        }
        return null;
      });
    if (!initial || this.isDisposed || request !== this.statusRequest) return;
    const { status, scope, settings } = initial;
    if (this.knownRevision !== status.revision) this.prefetch.discard();
    this.knownRevision = status.revision;
    this.failurePopup.update(status);
    this.syncMonitor.showSyncNotice(status);
    const contactsChanged = this.canUseContacts !== settings.useContacts;
    this.setContactsEnabled(settings.useContacts);
    const signature = JSON.stringify(scope);
    let hasFilterChanged = false;
    if (signature !== this.scopeSignature) {
      const effectiveKeys = () =>
        this.folderSelect.value
          ? selectedFolderKeys(this.folderSelect)
          : Array.from(this.folderSelect.options)
              .filter((option) => option.value && !option.dataset.accountScope)
              .map((option) => option.value);
      const selectedFolder = this.folderSelect.value;
      const account = this.folderSelect.selectedOptions[0]?.dataset.accountScope;
      const previousKeys = effectiveKeys();
      renderSearchForm(this.folderSelect, scope);
      restoreFilterOption(this.folderSelect, selectedFolder, account);
      hasFilterChanged =
        (selectedFolder !== '' && !this.folderSelect.value) ||
        JSON.stringify(previousKeys) !== JSON.stringify(effectiveKeys());
      this.scopeSignature = signature;
    }
    this.idleSummary = this.summary(scope);
    if (this.idle && !this.prefetch.hasPendingTimer && !this.isComposing) {
      this.conditions?.setIdle(
        requireElement(this.document, 'setup-link', HTMLAnchorElement).hidden,
      );
      this.notice.textContent = this.idleSummary;
    }
    const generationChanged =
      this.knownGeneration !== undefined &&
      status.generation !== undefined &&
      status.generation !== this.knownGeneration;
    if (status.generation !== undefined) this.knownGeneration = status.generation;
    const updated =
      this.resultRevision !== null &&
      status.revision !== undefined &&
      status.revision !== this.resultRevision;
    const levelChanged = this.contentLevel !== status.contentLevel;
    this.contentLevel = status.contentLevel;
    if (levelChanged) {
      this.places.setContentLevel(this.contentLevel);
    }
    if (
      this.indexInvalidated ||
      contactsChanged ||
      hasFilterChanged ||
      levelChanged ||
      generationChanged
    ) {
      this.indexInvalidated = false;
      // 権限や範囲の変更・索引消去では、以前の範囲で取得した本文を画面に残さない。
      this.clearResults();
      if (this.draftChanged || this.isComposing) {
        this.cancelRequest();
        this.pagination.finishLoading();
        this.prefetch.discard();
      } else this.search(!this.idle, this.idle);
    } else if (updated) {
      this.refreshDuringInitialSync(status);
    }

    this.scheduleStatusPoll(status.isRunning);
  }

  private hasOpenInteraction(): boolean {
    return !!this.document.querySelector(
      '#document-preview[aria-modal="true"], .related-trigger[aria-expanded="true"], #query-pills input',
    );
  }

  private refreshDuringInitialSync(status: IndexStatus): void {
    if (
      this.idle ||
      this.draftChanged ||
      this.isComposing ||
      this.prefetch.hasPendingTimer ||
      this.results.getAttribute('aria-busy') === 'true'
    )
      return;
    if (
      this.syncMonitor.tryClaimInitialSyncRefresh(
        status,
        this.pagination.currentPage,
        this.hasOpenInteraction(),
      )
    ) {
      this.cursorRetries = this.staleRetries = this.targetPage = 0;
      this.silentRefresh = true;
      this.pagination.cancelPage();
      this.results.setAttribute('aria-busy', 'true');
      this.startWorkerSearch();
    }
  }

  showError(error: unknown): void {
    if (!this.isDisposed) this.notice.textContent = errorMessage(error);
  }

  dispose(): void {
    this.isDisposed = true;
    this.listeners.abort();
    this.cancelRequest();
    this.prefetch.dispose();
    this.syncMonitor.dispose();
    this.worker?.dispose();
    if (this.compositionLatchTimer !== null) clearTimeout(this.compositionLatchTimer);
    this.opener.dispose();
    this.results.replaceChildren();
  }
}
