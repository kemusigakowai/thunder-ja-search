import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PerformanceRecorder,
  performanceRecorder,
  type PerformanceStage,
} from '../../../src/diagnostics/performance-recorder';
import { EMPTY_FILTERS, INITIAL_META, type DocumentRecord } from '../../../src/domain/models';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { BodyIndexer } from '../../../src/services/body-indexer';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { attachSqlitePort, detachSqlitePort } from '../../../src/storage/sqlite/sqlite-client';
import { SqliteIndex } from '../../../src/storage/sqlite/sqlite-index';
import { SqlitePrimary } from '../../../src/storage/sqlite/sqlite-primary';
import { SqliteSearchReader } from '../../../src/storage/sqlite/sqlite-reader';
import {
  handlePrimaryRead,
  handleSqliteQuery,
} from '../../../src/storage/sqlite/sqlite-read-operations';
import type { SqliteRequest } from '../../../src/storage/sqlite/sqlite-client';
import {
  collectSearchDiagnostics,
  provideSearchDiagnostics,
} from '../../../src/ui/shared/search-diagnostics';
import { decodeDiagnostics, decodeIndexStatus } from '../../../src/ui/shared/view-models';

afterEach(() => {
  detachSqlitePort();
  performanceRecorder.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PerformanceRecorder', () => {
  it('bounds samples and exposes only aggregate numeric data', () => {
    const recorder = new PerformanceRecorder();
    for (let index = 0; index < 130; index += 1) recorder.record('search.scan', index);
    const snapshot = recorder.snapshot();
    const stage = snapshot.stages['search.scan'];
    expect([...stage.samples].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 128 }, (_, i) => i + 2),
    );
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

  it('finishes search diagnostics collection early for 0 tabs, all acked tabs, and caps at 16 tabs', async () => {
    vi.useFakeTimers();

    // 0 open tabs: resolves right after the 80ms discovery window instead of waiting 1500ms.
    let zeroResolved = false;
    const zeroPromise = collectSearchDiagnostics().then((pages) => {
      zeroResolved = true;
      return pages;
    });
    await vi.advanceTimersByTimeAsync(79);
    expect(zeroResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await zeroPromise).toEqual([]);

    // 2 open tabs where one responds at 200ms: resolves at 200ms without waiting 1500ms.
    const abortTwo = new AbortController();
    const emptySnapshot = new PerformanceRecorder().snapshot();
    provideSearchDiagnostics(async () => ({ ui: emptySnapshot, worker: null }), abortTwo.signal);
    let started!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    provideSearchDiagnostics(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ ui: emptySnapshot, worker: emptySnapshot }), 200);
          started();
        }),
      abortTwo.signal,
    );
    let twoResolved = false;
    const twoPromise = collectSearchDiagnostics().then((pages) => {
      twoResolved = true;
      return pages;
    });
    await slowStarted; // BroadcastChannel deliveries use the real event loop.
    await vi.advanceTimersByTimeAsync(199);
    expect(twoResolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await twoPromise).toHaveLength(2);
    abortTwo.abort();

    // 20 open tabs: caps collected responses at 16 and finishes early.
    const abortMany = new AbortController();
    const snapshot = vi.fn(async () => ({ ui: emptySnapshot, worker: null }));
    for (let i = 0; i < 20; i += 1) {
      provideSearchDiagnostics(snapshot, abortMany.signal);
    }
    const manyPromise = collectSearchDiagnostics();
    await vi.advanceTimersByTimeAsync(10);
    expect(await manyPromise).toHaveLength(16);
    expect(snapshot).toHaveBeenCalledTimes(16);
    abortMany.abort();
  });

  it('releases the collector on disposal and times out an acknowledged tab that never responds', async () => {
    vi.useFakeTimers();
    const tab = new BroadcastChannel('thunder-ja-search.diagnostics');
    try {
      let granted!: () => void;
      const nextGrant = () =>
        new Promise<void>((resolve) => {
          granted = resolve;
        });
      tab.onmessage = ({ data }) => {
        if (data.type === 'request')
          tab.postMessage({ type: 'ack', id: data.id, tabId: 'stalled-tab', targeted: true });
        else if (data.type === 'collect') granted();
      };
      const controller = new AbortController();
      const first = nextGrant();
      const disposed = collectSearchDiagnostics(controller.signal);
      await first;
      controller.abort();
      expect(await disposed).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      const second = nextGrant();
      let settled = false;
      const live = collectSearchDiagnostics().then((pages) => {
        settled = true;
        return pages;
      });
      await second;
      await vi.advanceTimersByTimeAsync(1749);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await live).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      tab.close();
    }
  });

  it('collects legacy responses and releases a slot when a snapshot throws', async () => {
    const legacy = new BroadcastChannel('thunder-ja-search.diagnostics');
    const controller = new AbortController();
    try {
      const ui = new PerformanceRecorder().snapshot();
      legacy.onmessage = ({ data }) => {
        if (data.type === 'request')
          legacy.postMessage({ type: 'response', id: data.id, page: { ui, worker: null } });
      };
      const failed = vi.fn(() => {
        throw Error('snapshot unavailable');
      });
      provideSearchDiagnostics(failed, controller.signal);
      expect(await collectSearchDiagnostics()).toEqual([{ ui, worker: null }]);
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      legacy.close();
      controller.abort();
    }
  });

  it('records body.normalize only when attachment extraction actually runs', async () => {
    const recorder = new PerformanceRecorder();
    const indexer = new BodyIndexer(recorder);
    const doc: DocumentRecord = {
      docId: 'doc-1',
      docNo: 1,
      version: 1,
      folderKey: 'inbox',
      subject: '件名',
      fromValues: [],
      toValues: [],
      sizeBytes: 100,
      isRead: false,
      isFlagged: false,
      hasAttachments: null,
      headerMessageId: null,
      sentAtMs: 1000,
      headerFingerprint: 'fp-1',
    };
    let withAttachment = false;
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('messenger', {
      runtime: { getURL: (path: string) => path },
      messages: {
        getFull: vi.fn(async () =>
          withAttachment
            ? {
                contentType: 'multipart/mixed',
                parts: [
                  { contentType: 'text/plain', body: '本文テスト' },
                  {
                    contentType: 'text/plain',
                    name: 'memo.txt',
                    partName: '1.2',
                    size: 12,
                  },
                ],
              }
            : { contentType: 'text/plain', body: '添付なし本文' },
        ),
        getAttachmentFile: vi.fn(async () => new File(['添付の中身'], 'memo.txt')),
      },
    });

    await indexer.fetch(1, doc, 1, undefined, true);
    expect(recorder.snapshot().stages['message.get-full'].count).toBe(1);
    expect(recorder.snapshot().stages['body.extract'].count).toBe(1);
    expect(recorder.snapshot().stages['body.normalize'].count).toBe(0);

    withAttachment = true;
    await indexer.fetch(2, doc, 1, undefined, false);
    expect(recorder.snapshot().stages['body.normalize'].count).toBe(0);

    await indexer.fetch(3, doc, 1, undefined, true);
    expect(recorder.snapshot().stages['body.normalize'].count).toBe(1);
  });

  it('counts both getFull attempts and attributes a failed second retrieval to Thunderbird', async () => {
    const { mail } = await import('../../contracts/storage/reading-fixtures');
    const doc = mail(1, '空のメール').document;
    const empty = { contentType: 'message/rfc822' };
    const getFull = vi
      .fn()
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(Error('offline'))
      .mockResolvedValue(empty);
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('messenger', { messages: { getFull } });
    const recorder = new PerformanceRecorder();
    const indexer = new BodyIndexer(recorder);
    const failed = await indexer.fetch(1, doc, 1);
    expect(failed.bodyState).toMatchObject({ kind: 'failed', errorCode: 'get_full_failed' });
    expect(recorder.snapshot().stages['message.get-full'].count).toBe(2);
    expect(recorder.snapshot().stages['body.extract'].count).toBe(1);
    recorder.clear();
    expect((await indexer.fetch(1, doc, 1)).bodyState.kind).toBe('unavailable');
    expect(recorder.snapshot().stages['message.get-full'].count).toBe(2);
    expect(recorder.snapshot().stages['body.extract'].count).toBe(2);
  });

  it('records storage.commit and storage.read on the SQLite backend', async () => {
    const sqlite = await sqlite3InitModule();
    const sqlDb = new sqlite.oo1.DB(':memory:');
    vi.stubGlobal('indexedDB', new IDBFactory());
    const idb = await new IndexDatabase().open();
    const channel = new MessageChannel();
    try {
      const index = new SqliteIndex(sqlDb);
      const primary = new SqlitePrimary(index);
      const folders = [
        {
          folderKey: 'inbox',
          accountId: 'acc1',
          accountName: 'Account',
          path: '/Inbox',
          name: 'Inbox',
          isSelected: true,
          specialUse: ['inbox'],
        },
      ];
      primary.initialize(INITIAL_META, folders, [], []);
      channel.port2.onmessage = ({
        data,
      }: MessageEvent<{ id: string; request: SqliteRequest }>) => {
        channel.port2.postMessage({ ack: data.id });
        const req = data.request;
        const value =
          req.op === 'primaryRead'
            ? handlePrimaryRead(index, primary, req, true)
            : req.op === 'primaryWrite'
              ? primary.mutate(req.command)
              : handleSqliteQuery(index, primary, req, true);
        channel.port2.postMessage({ reply: data.id, value });
      };
      channel.port2.start();
      attachSqlitePort(channel.port1);

      const writer = new IndexMutationWriter(idb);
      writer.preferSqlite();
      performanceRecorder.clear();

      await writer.upsert({
        document: {
          docId: 'm1',
          docNo: 1,
          version: 1,
          folderKey: 'inbox',
          subject: '診断テスト',
          fromValues: [],
          toValues: [],
          sizeBytes: 32,
          isRead: false,
          isFlagged: false,
          hasAttachments: false,
          headerMessageId: null,
          sentAtMs: 1_700_000_000_000,
          headerFingerprint: 'h1',
        },
        content: {
          generation: INITIAL_META.generation,
          docNo: 1,
          normalizationVersion: 4,
          extractionVersion: 2,
          bodyState: { kind: 'ready', indexedAtMs: 1 },
          bodyFingerprint: 'b1',
          values: [
            {
              field: 'body',
              valueId: 'body:0',
              literalText: 'SQLite計測確認本文',
              normalizedText: 'sqlite計測確認本文',
            },
          ],
        },
      });

      const afterCommit = performanceRecorder.snapshot().stages['storage.commit'];
      expect(afterCommit.count).toBe(1);
      expect(afterCommit.totalItems).toBe(1);

      const reader = new SqliteSearchReader(idb);
      const parsed = parseSearchQuery('計測確認');
      if (!parsed.ok) throw new Error('invalid_test_query');
      const meta = await reader.readMeta();
      const rows = [];
      for await (const batch of reader.iterateRanked(
        parsed.value,
        'normalized',
        EMPTY_FILTERS,
        new Set(['inbox']),
        [],
        meta,
        () => false,
        'desc',
        false,
      )) {
        rows.push(...batch);
      }
      expect(rows).toHaveLength(1);
      const afterRead = performanceRecorder.snapshot().stages['storage.read'];
      expect(afterRead.count).toBeGreaterThanOrEqual(2);
      expect(afterRead.totalItems).toBe(1);
      const bySubject = parseSearchQuery('件名：診断テスト');
      if (!bySubject.ok) throw Error('invalid_test_query');
      const headerRows = [];
      for await (const batch of reader.iterateRanked(
        bySubject.value,
        'normalized',
        EMPTY_FILTERS,
        new Set(['inbox']),
        [],
        meta,
        () => false,
      ))
        headerRows.push(...batch);
      expect(headerRows).toHaveLength(1);
      expect(headerRows[0]?.content.values).toEqual([]);
    } finally {
      channel.port2.close();
      sqlDb.close();
      idb.close();
    }
  });
});
