import { afterEach, expect, it, vi } from 'vitest';
import { INITIAL_META, type IndexMeta } from '../../../src/domain/models';
import { restoreIndexSchedule, scheduleIndexFailure } from '../../../src/services/index-recovery';

afterEach(() => vi.unstubAllGlobals());

it('backs off at 30s, 2m and 10m, stops on the fourth failure and respects manual pauses', async () => {
  const now = 100000;
  const time = vi.spyOn(Date, 'now').mockReturnValue(now);
  const alarms = { create: vi.fn(), clear: vi.fn() };
  vi.stubGlobal('messenger', { alarms });
  let meta: IndexMeta = { ...INITIAL_META };
  const reader = { readMeta: async () => meta };
  const writer = {
    updateMeta: async (patch: Partial<IndexMeta>) => {
      meta = { ...meta, ...patch };
    },
  };
  try {
    for (const delay of [30000, 120000, 600000]) {
      await scheduleIndexFailure(reader, writer, new Error('temporary'));
      expect(meta).toMatchObject({ isPaused: false, nextRetryAtMs: now + delay });
      expect(alarms.create).toHaveBeenLastCalledWith('index-retry-backoff', { when: now + delay });
    }
    await scheduleIndexFailure(reader, writer, new Error('temporary'));
    expect(meta).toMatchObject({
      isPaused: true,
      pauseReason: 'error',
      consecutiveErrors: 4,
      nextRetryAtMs: null,
    });
    await restoreIndexSchedule(reader, writer, true);
    expect(meta).toMatchObject({ isPaused: false, lastErrorCode: null, consecutiveErrors: 0 });
    await scheduleIndexFailure(reader, writer, new Error('storage_quota_exceeded'));
    await restoreIndexSchedule(reader, writer, true);
    expect(meta).toMatchObject({
      isPaused: true,
      pauseReason: 'error',
      lastErrorCode: 'quota_exceeded',
    });
    for (const stopped of [
      { ...INITIAL_META, isPaused: true },
      { ...INITIAL_META, isPaused: true, pauseReason: 'user' as const },
    ]) {
      meta = stopped;
      await restoreIndexSchedule(reader, writer, true);
      await scheduleIndexFailure(reader, writer, new Error('temporary'));
      expect(meta).toBe(stopped);
    }
  } finally {
    time.mockRestore();
  }
});
