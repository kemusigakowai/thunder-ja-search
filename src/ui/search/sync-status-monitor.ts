import { requireElement, runUiOperation, syncNotice } from '../shared/dom';
import type { IndexStatus } from '../shared/view-models';

/** 同期状態の定期ポーリング・案内表示・初回同期中の自動再検索間隔を管理する。 */
export class SyncStatusMonitor {
  private pollingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAutoRefreshAt = -Infinity;
  private disposed = false;

  constructor(private readonly document: Document) {}

  showSyncNotice(status: IndexStatus): void {
    const notice = syncNotice(status);
    const box = requireElement(this.document, 'sync-coverage', HTMLElement);
    const label = requireElement(this.document, 'sync-notice', HTMLElement);
    const link = requireElement(this.document, 'sync-settings', HTMLAnchorElement);
    if (label.textContent !== notice.text) label.textContent = notice.text;
    if (link.textContent !== notice.link) link.textContent = notice.link;
    link.hidden = !notice.link;
    box.hidden = !notice.text;
  }

  schedulePoll(
    isRunning: boolean,
    onTick: () => Promise<void>,
    onError: (error: unknown) => void,
  ): void {
    if (this.disposed) return;
    if (this.pollingTimer !== null) clearTimeout(this.pollingTimer);
    this.pollingTimer = setTimeout(
      () => {
        this.pollingTimer = null;
        runUiOperation(onTick(), (error) => {
          onError(error);
          this.schedulePoll(false, onTick, onError);
        });
      },
      isRunning ? 2000 : 10000,
    );
  }

  /** 初回同期中のサイレント再検索を実行してよいかを判定し、実行時刻を記録する。 */
  tryClaimInitialSyncRefresh(
    status: IndexStatus,
    currentPage: number,
    hasOpenInteraction: boolean,
  ): boolean {
    if (
      !status.isRunning ||
      status.lastCheckedAtMs !== null ||
      currentPage !== 0 ||
      hasOpenInteraction
    ) {
      return false;
    }
    const now = performance.now();
    if (now - this.lastAutoRefreshAt < 4000) return false;
    this.lastAutoRefreshAt = now;
    return true;
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollingTimer !== null) clearTimeout(this.pollingTimer);
    this.pollingTimer = null;
  }
}
