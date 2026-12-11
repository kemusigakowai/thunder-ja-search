export type PerformanceStage =
  | 'runtime.queue'
  | 'message.resolve'
  | 'message.open'
  | 'message.get-full'
  | 'body.extract'
  | 'body.normalize'
  | 'storage.commit'
  | 'storage.read'
  | 'sync.scan'
  | 'sync.queue'
  | 'search.scan'
  | 'search.page'
  | 'ui.render';

const STAGES: readonly PerformanceStage[] = [
  'runtime.queue',
  'message.resolve',
  'message.open',
  'message.get-full',
  'body.extract',
  'body.normalize',
  'storage.commit',
  'storage.read',
  'sync.scan',
  'sync.queue',
  'search.scan',
  'search.page',
  'ui.render',
];
const MAX_SAMPLES = 128;
const MAX_COUNT = 1_000_000_000;
const MAX_TOTAL_MS = 1_000_000_000_000;

export interface PerformanceStageSnapshot {
  readonly count: number;
  readonly totalMs: number;
  readonly totalItems: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly samples: readonly number[];
}

export interface PerformanceSnapshot {
  readonly version: 1;
  readonly stages: Readonly<Record<PerformanceStage, PerformanceStageSnapshot>>;
}

interface MutableStats {
  count: number;
  totalMs: number;
  totalItems: number;
  minMs: number | null;
  maxMs: number | null;
  samples: number[];
  nextSample: number;
}

function createStats(): MutableStats {
  return {
    count: 0,
    totalMs: 0,
    totalItems: 0,
    minMs: null,
    maxMs: null,
    samples: [],
    nextSample: 0,
  };
}

function isStage(value: unknown): value is PerformanceStage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

function percentile(samples: readonly number[], fraction: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
  return sorted[index] ?? null;
}

/** 内容や識別子を保持せず、固定された工程の時間だけを短期間集計する。 */
export class PerformanceRecorder {
  private readonly stats = new Map<PerformanceStage, MutableStats>(
    STAGES.map((stage) => [stage, createStats()]),
  );

  record(stage: PerformanceStage, durationMs: number, items = 0): void {
    if (!isStage(stage)) throw new TypeError('invalid_performance_stage');
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError('invalid_performance_duration');
    }
    if (!Number.isSafeInteger(items) || items < 0)
      throw new RangeError('invalid_performance_items');
    const current = this.stats.get(stage);
    if (!current) throw new TypeError('invalid_performance_stage');
    current.count = Math.min(MAX_COUNT, current.count + 1);
    current.totalMs = Math.min(MAX_TOTAL_MS, current.totalMs + durationMs);
    current.totalItems = Math.min(MAX_COUNT, current.totalItems + items);
    current.minMs = current.minMs === null ? durationMs : Math.min(current.minMs, durationMs);
    current.maxMs = current.maxMs === null ? durationMs : Math.max(current.maxMs, durationMs);
    current.samples[current.nextSample] = durationMs;
    current.nextSample = (current.nextSample + 1) % MAX_SAMPLES;
  }

  async measure<T>(
    stage: PerformanceStage,
    task: () => Promise<T>,
    items: number | (() => number) = 0,
  ): Promise<T> {
    if (!isStage(stage)) throw new TypeError('invalid_performance_stage');
    if (typeof task !== 'function') throw new TypeError('invalid_performance_task');
    const startedAtMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
      return await task();
    } finally {
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      this.record(
        stage,
        Math.max(0, nowMs - startedAtMs),
        typeof items === 'function' ? items() : items,
      );
    }
  }

  snapshot(): PerformanceSnapshot {
    const stages = {} as Record<PerformanceStage, PerformanceStageSnapshot>;
    for (const stage of STAGES) {
      const current = this.stats.get(stage);
      if (!current) continue;
      const samples = [...current.samples];
      stages[stage] = {
        count: current.count,
        totalMs: current.totalMs,
        totalItems: current.totalItems,
        minMs: current.minMs,
        maxMs: current.maxMs,
        p50Ms: percentile(samples, 0.5),
        p95Ms: percentile(samples, 0.95),
        samples,
      };
    }
    return { version: 1, stages };
  }

  clear(): void {
    for (const stage of STAGES) this.stats.set(stage, createStats());
  }
}

export const performanceRecorder = new PerformanceRecorder();
