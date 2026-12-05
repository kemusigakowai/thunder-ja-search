import { afterEach, expect, it, vi } from 'vitest';
import { runIndexWork } from '../../../src/services/index-worker-client';

const job = { type: 'readings', names: [] } as const;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reuses the index worker during a burst, releases it while idle, and starts a new one', async () => {
  vi.useFakeTimers();
  const instances: FakeWorker[] = [];
  class FakeWorker {
    readonly terminate = vi.fn();
    readonly postMessage = vi.fn();
    onmessage: ((event: { data: { ok: boolean; value: never[] } }) => void) | null = null;
    constructor() {
      instances.push(this);
    }
    finish(): void {
      this.onmessage?.({ data: { ok: true, value: [] } });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('messenger', { runtime: { getURL: () => 'index-worker.js' } });

  const first = runIndexWork(job);
  await vi.advanceTimersByTimeAsync(0);
  const active = instances[0];
  if (!active) throw new Error('worker_not_started');
  active.finish();
  await first;
  await vi.advanceTimersByTimeAsync(59_999);
  const second = runIndexWork(job);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(instances).toHaveLength(1);
  expect(active.postMessage).toHaveBeenCalledTimes(2);
  expect(active.terminate).not.toHaveBeenCalled();
  active.finish();
  await second;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(active.terminate).toHaveBeenCalledTimes(1);
  const third = runIndexWork(job);
  await vi.advanceTimersByTimeAsync(0);
  expect(instances).toHaveLength(2);
  const replacement = instances[1];
  if (!replacement) throw new Error('worker_not_restarted');
  replacement.finish();
  await third;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(replacement.terminate).toHaveBeenCalledTimes(1);
});

it('runs the window fallback without scheduling an idle timer', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', undefined);
  await expect(runIndexWork(job)).resolves.toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
