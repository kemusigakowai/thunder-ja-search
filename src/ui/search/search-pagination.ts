import type { SearchPage } from '../shared/view-models';
import { message, requireElement } from '../shared/dom';

export class SearchPagination {
  private loadingTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly searchButton;
  private loadingText = '';
  private pageIndex = 0;
  private total = 0;
  private cursor: string | null = null;
  pagePending = false;
  private keepPosition = false;
  private readonly pager;
  private readonly resultCount;
  readonly cancelButton;

  constructor(
    private readonly document: Document,
    private readonly results: HTMLElement,
  ) {
    this.pager = requireElement(document, 'pagination', HTMLElement);
    this.resultCount = requireElement(document, 'result-count', HTMLElement);
    this.searchButton = requireElement(document, 'search-button', HTMLButtonElement);
    this.cancelButton = requireElement(document, 'cancel-search', HTMLButtonElement);
  }

  get currentPage(): number {
    return this.pageIndex;
  }

  get hasCursor(): boolean {
    return this.cursor !== null;
  }

  bind(gotoPage: (index: number) => void, signal: AbortSignal): void {
    this.pager.addEventListener(
      'click',
      (event) => {
        const button =
          event.target instanceof Element ? event.target.closest('button[data-page]') : null;
        if (!(button instanceof HTMLButtonElement) || button.disabled) return;
        gotoPage(Number(button.dataset.page));
      },
      { signal },
    );
  }

  hide(): void {
    this.pager.hidden = true;
  }

  cancelPage(): void {
    this.cursor = null;
    this.pagePending = false;
  }

  cancelDelay(): void {
    if (this.loadingTimer !== null) clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    if (this.cancelTimer !== null) clearTimeout(this.cancelTimer);
    this.cancelTimer = null;
  }

  clear(): void {
    this.cancelPage();
    this.hide();
    this.pageIndex = 0;
    this.total = 0;
    this.resultCount.textContent = '';
  }

  showPrevious(displayedCount: number): void {
    this.resultCount.textContent = displayedCount
      ? message('previousResultCount', String(displayedCount))
      : '';
  }

  acceptCursor(page: SearchPage): void {
    this.cursor = page.cursor;
    this.total = page.total;
  }

  showPage(page: SearchPage, pageSize: number): void {
    const { pageIndex, total } = page;
    const changedPage = this.pagePending && !this.keepPosition;
    this.pagePending = false;
    this.pageIndex = pageIndex;
    this.acceptCursor(page);
    this.renderPagination(pageSize);
    if (changedPage) {
      const pane = requireElement(this.document, 'result-pane', HTMLElement);
      if (
        this.pager.contains(this.document.activeElement) ||
        this.document.activeElement === this.document.body
      ) {
        requireElement(this.document, 'result-heading', HTMLElement).focus({
          preventScroll: true,
        });
      }
      pane.scrollTop = 0;
    }

    const start = this.pageIndex * pageSize;
    if (page.mailTotal !== undefined && page.mailTotal !== total) {
      const labels = [total, page.mailTotal, start + 1, start + page.hits.length].map((n) =>
        n.toLocaleString('ja-JP'),
      );
      this.resultCount.textContent =
        total <= pageSize
          ? message('searchThreadCount', labels.slice(0, 2))
          : message('searchThreadRange', labels);
      return;
    }
    this.resultCount.textContent =
      total <= pageSize
        ? message('totalCount', total.toLocaleString('ja-JP'))
        : message(
            'searchPageRange',
            [total, start + 1, start + page.hits.length].map((count) =>
              count.toLocaleString('ja-JP'),
            ),
          );
  }

  preview(hits: number, foundCount: number, pageSize: number): void {
    this.loadingText =
      hits >= pageSize
        ? message('searchPreviewFull', String(pageSize))
        : message('searchPreviewPartial', foundCount.toLocaleString('ja-JP'));
    if (this.loadingTimer === null) this.resultCount.textContent = this.loadingText;
  }

  beginPage(
    index: number,
    pageSize: number,
    displayedCount: number,
    keepPosition = false,
  ): string | null {
    if (
      !this.cursor ||
      this.pagePending ||
      index < 0 ||
      index >= Math.max(1, Math.ceil(this.total / pageSize))
    )
      return null;
    this.pagePending = true;
    this.keepPosition = keepPosition;
    for (const button of this.pager.querySelectorAll('button')) button.disabled = true;
    this.startLoading(message('searchPageLoading', String(index + 1)), displayedCount);
    return this.cursor;
  }

  startLoading(text: string, displayedCount: number): void {
    this.cancelDelay();
    this.loadingText = text;
    this.results.setAttribute('aria-busy', 'true');
    if (displayedCount) this.results.dataset.updating = 'true';
    this.loadingTimer = setTimeout(() => {
      this.loadingTimer = null;
      this.resultCount.dataset.loading = '';
      this.resultCount.textContent = this.loadingText;
    }, 200);
    this.cancelTimer = setTimeout(() => {
      this.cancelTimer = null;
      this.showCancel(true);
    }, 450);
  }

  finishLoading(): void {
    this.cancelDelay();
    this.results.setAttribute('aria-busy', 'false');
    delete this.results.dataset.updating;
    delete this.resultCount.dataset.loading;
    this.showCancel(false);
  }

  private showCancel(show: boolean): void {
    const previous = show ? this.searchButton : this.cancelButton;
    const next = show ? this.cancelButton : this.searchButton;
    const transferFocus = this.document.activeElement === previous;
    this.searchButton.hidden = show;
    this.cancelButton.hidden = !show;
    this.cancelButton.disabled = !show;
    if (transferFocus) next.focus({ preventScroll: true });
  }

  private renderPagination(pageSize: number): void {
    const pages = Math.ceil(this.total / pageSize);
    this.pager.replaceChildren();
    this.pager.hidden = pages <= 1;
    if (pages <= 1) return;
    const add = (index: number, text: string, numbered = false) => {
      const button = this.document.createElement('button');
      button.type = 'button';
      button.dataset.page = String(index);
      button.textContent = text;
      if (numbered)
        button.setAttribute('aria-label', message('searchPageNumber', String(index + 1)));
      if (numbered && index === this.pageIndex) button.setAttribute('aria-current', 'page');
      button.disabled = index === this.pageIndex || index < 0 || index >= pages;
      this.pager.append(button);
    };
    add(this.pageIndex - 1, message('previousPage'));
    const visible = new Set([0, pages - 1, this.pageIndex - 1, this.pageIndex, this.pageIndex + 1]);
    let previous = -1;
    for (const index of [...visible].filter((i) => i >= 0 && i < pages).sort((a, b) => a - b)) {
      if (previous >= 0 && index > previous + 1) this.pager.append('…');
      add(index, String(index + 1), true);
      previous = index;
    }
    add(this.pageIndex + 1, message('nextPage'));
  }
}
