import { describe, expect, it } from 'vitest';
import { BoundedBodyFetchQueue } from '../../../src/services/bounded-body-fetch-queue';

describe('BoundedBodyFetchQueue', () => {
  it('runs no more than two tasks at once', async () => {
    const queue = new BoundedBodyFetchQueue<void>(2);
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tasks = [1, 2].map(() =>
      queue.enqueue(async () => {
        active++;
        peak = Math.max(peak, active);
        await gate;
        active--;
      }),
    );
    await Promise.resolve();
    expect(peak).toBe(2);
    release();
    tasks.push(
      ...Array.from({ length: 3 }, () =>
        queue.enqueue(async () => {
          active++;
          peak = Math.max(peak, active);
          active--;
        }),
      ),
    );
    await Promise.all(tasks);
    await queue.drain();
    expect(peak).toBe(2);
  });

  it('releases an aborted capacity waiter before the occupied slot finishes', async () => {
    const queue = new BoundedBodyFetchQueue<void>(1);
    let finish!: () => void;
    const active = queue.enqueue(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const signal = new AbortController();
    const waiting = queue.waitForCapacity(signal.signal);
    signal.abort();
    await waiting;
    finish();
    await active;
  });

  it('drains after a synchronous task error and releases capacity waiters on close', async () => {
    const queue = new BoundedBodyFetchQueue<void>(1);
    const first = queue.enqueue(() => {
      throw new Error('task_failed');
    });
    await expect(first).rejects.toThrow('task_failed');
    let finish!: () => void;
    const hold = queue.enqueue(
      async () => await new Promise<void>((resolve) => (finish = resolve)),
    );
    const waiting = queue.waitForCapacity();
    queue.close();
    await waiting;
    finish();
    await expect(queue.drain()).resolves.toBeUndefined();
    await hold;
  });
});
