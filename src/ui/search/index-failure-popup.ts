import { message, requireElement } from '../shared/dom';
import type { IndexStatus } from '../shared/view-models';

export class IndexFailurePopup {
  private failureStatus: IndexStatus | null = null;
  private dismissedFailure: { count: number; code: string | null } | null = null;

  update(status: IndexStatus): void {
    this.failureStatus = status;
    const { failedCount, lastErrorCode } = status;
    const unfinished =
      status.pendingCount > 0 ||
      status.discoveredCount > status.documentCount ||
      (status.isRebuilding === true &&
        (status.indexDocumentTotal ?? 0) > (status.indexedDocumentCount ?? 0));
    const dismissed = this.dismissedFailure;
    const visible =
      (failedCount > 0 || (lastErrorCode !== null && unfinished)) &&
      !(
        dismissed &&
        (lastErrorCode === null || dismissed.code === lastErrorCode) &&
        dismissed.count >= failedCount
      );
    const popup = requireElement(this.document, 'index-failure-popup', HTMLElement);
    popup.hidden = !visible;
    const text = requireElement(this.document, 'index-failure-text', HTMLElement);
    const value = visible
      ? failedCount
        ? message('indexFailureCount', failedCount.toLocaleString('ja-JP'))
        : message('indexFailurePending')
      : '';
    if (text.textContent !== value) text.textContent = value;
  }

  constructor(
    private readonly document: Document,
    signal: AbortSignal,
  ) {
    const storageKey = 'thunder-ja-search.index-failure-dismissed';
    try {
      const stored: unknown = JSON.parse(
        document.defaultView?.sessionStorage.getItem(storageKey) ?? 'null',
      );
      if (
        stored &&
        typeof stored === 'object' &&
        'count' in stored &&
        typeof stored.count === 'number' &&
        Number.isSafeInteger(stored.count) &&
        stored.count >= 0 &&
        'code' in stored &&
        (stored.code === null || typeof stored.code === 'string')
      ) {
        this.dismissedFailure = { count: stored.count, code: stored.code };
      }
    } catch {
      /* Session storage can be unavailable. */
    }
    requireElement(document, 'dismiss-index-failure', HTMLButtonElement).addEventListener(
      'click',
      () => {
        if (!this.failureStatus) return;
        this.dismissedFailure = {
          count: this.failureStatus.failedCount,
          code: this.failureStatus.lastErrorCode,
        };
        this.update(this.failureStatus);
        try {
          document.defaultView?.sessionStorage.setItem(
            storageKey,
            JSON.stringify(this.dismissedFailure),
          );
        } catch {
          /* Keep the dismissal in memory. */
        }
      },
      { signal },
    );
  }
}
