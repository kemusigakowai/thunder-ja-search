/**
 * 本文取得のような外部API処理を一定数だけ並列に実行するキュー。
 * close() 後に新しい処理は開始せず、既に開始した処理の完了は待てる。
 */
export class BoundedBodyFetchQueue<T> {
  private readonly pending: Array<{
    readonly task: () => Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason: unknown) => void;
  }> = [];
  private active = 0;
  private closed = false;
  private drainPromise: Promise<void> | null = null;
  private resolveDrain: (() => void) | null = null;
  private readonly capacityWaiters: Array<() => void> = [];

  constructor(private concurrency: number) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error('invalid_queue_concurrency');
    }
  }

  setConcurrency(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_queue_concurrency');
    this.concurrency = limit;
    this.pump();
    this.resolveCapacityWaiters();
  }

  enqueue(task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('body_fetch_queue_closed'));
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.push({ task, resolve, reject });
    });
    this.pump();
    return promise;
  }

  async waitForCapacity(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    if (this.closed || this.active + this.pending.length < this.concurrency) return;
    await new Promise<void>((resolve) => {
      const wake = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        const i = this.capacityWaiters.indexOf(wake);
        if (i >= 0) this.capacityWaiters.splice(i, 1);
        wake();
      };
      this.capacityWaiters.push(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  close(): void {
    this.closed = true;
    while (this.pending.length) this.pending.shift()?.reject(new Error('body_fetch_cancelled'));
    this.resolveCapacityWaiters();
    this.resolveIfDrained();
  }

  async drain(): Promise<void> {
    if (this.active === 0 && this.pending.length === 0) return;
    if (!this.drainPromise)
      this.drainPromise = new Promise<void>((resolve) => {
        this.resolveDrain = resolve;
      });
    await this.drainPromise;
  }

  private pump(): void {
    while (!this.closed && this.active < this.concurrency && this.pending.length) {
      const item = this.pending.shift();
      if (!item) return;
      this.active++;
      void Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.active--;
          this.pump();
          this.resolveCapacityWaiters();
          this.resolveIfDrained();
        });
    }
  }

  private resolveIfDrained(): void {
    if (this.active !== 0 || this.pending.length !== 0) return;
    this.resolveDrain?.();
    this.resolveDrain = null;
    this.drainPromise = null;
  }

  private resolveCapacityWaiters(): void {
    if (!this.closed && this.active + this.pending.length >= this.concurrency) return;
    const waiters = this.capacityWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}
