import { describe, expect, it, vi } from 'vitest';
import type { IndexJob } from '../../../src/domain/models';
import { JobScheduler } from '../../../src/services/job-scheduler';

function job(overrides: Partial<IndexJob> = {}): IndexJob {
  return {
    jobId: 'job',
    docId: 'doc',
    expectedVersion: 1,
    scopeRevision: 1,
    generation: 1,
    state: 'queued',
    claimToken: null,
    attempts: 0,
    nextRunAtMs: 0,
    ...overrides,
  };
}

describe('JobScheduler', () => {
  it('prioritizes pending work and excludes terminal failures', async () => {
    const jobs = [
      job({ jobId: 'recheck', docId: 'recheck', reason: 'revalidate' }),
      job({ jobId: 'new', docId: 'new', reason: 'initial' }),
      job({ jobId: 'failed', docId: 'failed', state: 'failed' }),
    ];
    const reader = { readJobs: vi.fn(async () => jobs) };
    const writer = {
      putJob: vi.fn(),
      claimBodyJob: vi.fn(),
      commitBodyJob: vi.fn(),
    };
    const scheduler = new JobScheduler(reader as never, writer as never);
    expect((await scheduler.due(1)).map((item) => item.docId)).toEqual(['new', 'recheck']);
  });

  it('reclaims expired running work and rotates revalidation order', async () => {
    const jobs = [
      job({ jobId: 'a', docId: 'a', folderKey: 'one', reason: 'revalidate' }),
      job({ jobId: 'b', docId: 'b', folderKey: 'two', reason: 'revalidate' }),
      job({ jobId: 'expired', docId: 'expired', state: 'running', leaseExpiresAtMs: 1 }),
    ];
    const reader = { readJobs: vi.fn(async () => jobs) };
    const writer = {
      putJob: vi.fn(),
      claimBodyJob: vi.fn(async (item: IndexJob) => item),
      commitBodyJob: vi.fn(),
    };
    const scheduler = new JobScheduler(reader as never, writer as never);
    expect((await scheduler.due(2)).map((item) => item.docId)).toEqual(['expired', 'a', 'b']);
    const first = await scheduler.due(2);
    const second = await scheduler.due(2);
    expect(first.slice(1).map((item) => item.docId)).not.toEqual(
      second.slice(1).map((item) => item.docId),
    );
  });
});
