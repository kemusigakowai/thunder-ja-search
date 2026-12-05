import type { BodyWrite, IndexMutationWriter } from '../storage/index-mutation-writer';

interface PendingBody extends BodyWrite {
  readonly stillCurrent: () => Promise<boolean>;
  readonly finish: (saved: boolean) => Promise<void>;
}

/** Fetch完了で取得スロットを返し、commit完了までclaimを更新し続ける。 */
export class BodyCommitBatch {
  private readonly pending: PendingBody[] = [];
  private active: Promise<void> | null = null;
  private characters = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failure: unknown = null;
  private static readonly batchSize = 64;
  constructor(
    private readonly writer: IndexMutationWriter,
    private readonly signal: AbortSignal,
  ) {}

  trackFetch(task: Promise<void>): void {
    void task.catch((error) => {
      if (!this.signal.aborted) this.failure ??= error;
    });
  }

  add(body: PendingBody): void {
    this.pending.push(body);
    this.characters += body.item.content.values.reduce((n, v) => n + v.literalText.length, 0);
    if (this.full()) this.start();
    else if (this.timer === null)
      this.timer = setTimeout(() => {
        this.timer = null;
        this.start();
      }, 500);
  }

  private full(): boolean {
    return this.pending.length >= BodyCommitBatch.batchSize || this.characters >= 2_000_000;
  }

  async waitForCapacity(): Promise<void> {
    while (this.full() && this.active) await this.active;
  }

  async drain(): Promise<void> {
    while (this.pending.length || this.active) {
      this.start();
      await this.active;
    }
    if (this.failure !== null) {
      const failure = this.failure;
      this.failure = null;
      throw failure;
    }
  }

  private start(): void {
    if (this.active || !this.pending.length) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.pending.splice(0, BodyCommitBatch.batchSize);
    this.characters = this.pending.reduce(
      (count, body) =>
        count + body.item.content.values.reduce((n, v) => n + v.literalText.length, 0),
      0,
    );
    this.active = this.flush(batch)
      .catch((error) => {
        this.failure ??= error;
      })
      .finally(() => {
        this.active = null;
        if (this.pending.length) this.start();
      });
  }

  private async flush(batch: readonly PendingBody[]): Promise<void> {
    let saved: ReadonlySet<string> = new Set();
    try {
      if (!this.signal.aborted)
        saved = await this.writer.commitBodyJobs(batch, this.signal, undefined, async () => {
          // Workerでgramを計算している間に移動・削除されたメールを除く。
          const ids = new Set<string>();
          await Promise.all(
            batch.map(async (body) => {
              if (this.signal.aborted) return;
              try {
                if (await body.stillCurrent()) ids.add(body.item.document.docId);
              } catch (error) {
                this.failure ??= error;
              }
            }),
          );
          return ids;
        });
    } finally {
      const cleanup = await Promise.allSettled(
        batch.map((body) => body.finish(saved.has(body.item.document.docId))),
      );
      for (const result of cleanup)
        if (result.status === 'rejected') this.failure ??= result.reason;
    }
  }
}
