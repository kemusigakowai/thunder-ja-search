import { describe, expect, it } from 'vitest';
import {
  PerformanceRecorder,
  type PerformanceStage,
} from '../../../src/diagnostics/performance-recorder';
import { decodeDiagnostics, decodeIndexStatus } from '../../../src/ui/shared/view-models';

describe('PerformanceRecorder', () => {
  it('bounds samples and exposes only aggregate numeric data', () => {
    const recorder = new PerformanceRecorder();
    for (let index = 0; index < 130; index += 1) recorder.record('search.scan', index);
    const snapshot = recorder.snapshot();
    const stage = snapshot.stages['search.scan'];
    expect(stage.samples).toHaveLength(128);
    expect(stage.p95Ms).toBeTypeOf('number');
    expect(JSON.stringify(snapshot)).not.toContain('private-canary');
    expect(Object.keys(snapshot)).toEqual(['version', 'stages']);
  });

  it('caps duration and item totals', () => {
    const recorder = new PerformanceRecorder();
    recorder.record('storage.commit', Number.MAX_VALUE, Number.MAX_SAFE_INTEGER);
    const stage = recorder.snapshot().stages['storage.commit'];
    expect(stage.totalMs).toBe(1_000_000_000_000);
    expect(stage.totalItems).toBe(1_000_000_000);
  });

  it('rejects invalid runtime inputs', () => {
    const recorder = new PerformanceRecorder();
    expect(() => recorder.record('bad-stage' as PerformanceStage, 1)).toThrow(
      'invalid_performance_stage',
    );
    expect(() => recorder.record('search.scan', Number.NaN)).toThrow(
      'invalid_performance_duration',
    );
    expect(() => recorder.record('search.scan', 1, -1)).toThrow('invalid_performance_items');
  });

  it('rejects private or negative diagnostic data at the UI boundary', () => {
    const stage = {
      count: 1,
      totalMs: 1,
      totalItems: 0,
      minMs: 1,
      maxMs: 1,
      p50Ms: 1,
      p95Ms: 1,
      samples: [1],
    };
    expect(() => decodeDiagnostics({ version: 1, stages: { privateCanary: stage } })).toThrow(
      'invalid_response',
    );
    expect(() =>
      decodeDiagnostics({ version: 1, stages: { 'search.scan': { ...stage, totalMs: -1 } } }),
    ).toThrow('invalid_response');
    expect(() =>
      decodeDiagnostics({
        version: 1,
        stages: { 'search.scan': { ...stage, samples: Array.from({ length: 129 }, () => 1) } },
      }),
    ).toThrow('invalid_response');
  });

  it('defaults only absent legacy counters and rejects malformed present counters', () => {
    const status = {
      documentCount: 0,
      readyCount: 0,
      pendingCount: 0,
      failedCount: 0,
      encryptedCount: 0,
      unavailableCount: 0,
      discoveredCount: 0,
      isRunning: false,
      isPaused: false,
      lastCheckedAtMs: null,
      lastErrorCode: null,
    };
    expect(decodeIndexStatus(status).recheckFailedCount).toBe(0);
    expect(() => decodeIndexStatus({ ...status, retryWaitingCount: null })).toThrow(
      'invalid_response',
    );
  });
});
