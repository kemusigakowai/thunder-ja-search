import type { IndexJob } from '../domain/models';
import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import type { IndexMutationWriter } from '../storage/index-mutation-writer';

export const MAX_JOB_ATTEMPTS = 5;
export const INITIAL_RETRY_DELAY_MS = 5 * 60_000;
export const MAX_RETRY_DELAY_MS = 60 * 60_000;

/** 永続ジョブのclaimと再試行時刻の計算を担当する。APIメールIDは保持しない。 */
export class JobScheduler {
  private revalidationCursor = 0;
  constructor(
    private readonly reader: IndexedDbIndexReader,
    private readonly writer: IndexMutationWriter,
    private readonly leaseMs = 120_000,
  ) {}

  async due(now = Date.now(), available?: readonly IndexJob[]): Promise<readonly IndexJob[]> {
    const jobs = available ?? (await this.reader.readJobs());
    const ordered = jobs
      .filter((job) => {
        const state = job.state;
        if (state === 'failed') return false;
        if (state === 'running') return (job.leaseExpiresAtMs ?? 0) <= now;
        return (state === 'queued' || state === 'retry_wait') && job.nextRunAtMs <= now;
      })
      .sort((a, b) => {
        const priority = (job: IndexJob): number => {
          const reason = job.reason;
          return reason === 'revalidate' ? 2 : reason === 'retry' ? 1 : 0;
        };
        return (
          priority(a) - priority(b) || a.nextRunAtMs - b.nextRunAtMs || a.attempts - b.attempts
        );
      });
    const revalidations = ordered.filter((job) => job.reason === 'revalidate');
    if (revalidations.length > 1) {
      const offset = this.revalidationCursor % revalidations.length;
      this.revalidationCursor = (this.revalidationCursor + 1) % revalidations.length;
      const rotated = [...revalidations.slice(offset), ...revalidations.slice(0, offset)];
      let index = 0;
      return ordered.map((job) => (job.reason === 'revalidate' ? (rotated[index++] ?? job) : job));
    }
    return ordered;
  }

  async claim(job: IndexJob, now = Date.now()): Promise<IndexJob | undefined> {
    return this.writer.claimBodyJob(job, this.leaseMs, now);
  }

  retryAt(attempts: number, now = Date.now()): number {
    const delay = Math.min(
      MAX_RETRY_DELAY_MS,
      INITIAL_RETRY_DELAY_MS * 2 ** Math.max(0, Math.min(attempts - 1, 10)),
    );
    return now + delay;
  }

  shouldRetry(attempts: number): boolean {
    return attempts < MAX_JOB_ATTEMPTS;
  }
}
