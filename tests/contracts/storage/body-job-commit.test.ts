import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BodyState,
  IndexJob,
  IndexStrategy,
  StoredDocument,
} from '../../../src/domain/models';
import { parseSearchQuery } from '../../../src/search/query-parser';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import * as sqliteClient from '../../../src/storage/sqlite/sqlite-client';

const databases: IDBDatabase[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});
function item(state: BodyState = { kind: 'ready', indexedAtMs: 1 }): StoredDocument {
  return {
    document: {
      docId: 'd',
      docNo: 1,
      version: 1,
      folderKey: 'f',
      headerMessageId: null,
      sentAtMs: 1,
      subject: '人工件名',
      fromValues: [],
      toValues: [],
      sizeBytes: 1,
      isRead: false,
      isFlagged: false,
      hasAttachments: true,
      headerFingerprint: 'header',
    },
    content: {
      generation: 1,
      docNo: 1,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [
        {
          field: 'body',
          valueId: 'body:0',
          literalText: '保存済み本文',
          normalizedText: '保存済み本文',
        },
      ],
      bodyState: state,
      bodyFingerprint: 'body-fingerprint',
    },
  };
}
function job(): IndexJob {
  return {
    jobId: 'd',
    docId: 'd',
    expectedVersion: 1,
    scopeRevision: 1,
    generation: 1,
    state: 'queued',
    reason: 'revalidate',
    attempts: 0,
    nextRunAtMs: 0,
    claimToken: null,
  };
}
async function setup(state?: BodyState, strategy: IndexStrategy = 'text') {
  const db = await new IndexDatabase(`body-commit-${crypto.randomUUID()}`).open();
  databases.push(db);
  const writer = new IndexMutationWriter(db);
  const reader = new IndexedDbIndexReader(db);
  if (strategy === 'ngram') {
    await writer.setIndexStrategy(strategy);
    await writer.rebuildPostings();
  }
  await writer.replaceScope([
    { folderKey: 'f', name: '人工', accountName: 'Account', isSelected: true },
  ]);
  await writer.upsert(item(state));
  return { db, writer, reader };
}
async function claimed(writer: IndexMutationWriter, now = 1000) {
  const value = await writer.claimBodyJob(job(), 100_000, now);
  if (!value) throw new Error('claim_missing');
  return value;
}
describe('body job atomic commit', () => {
  it.each(['text', 'ngram'] as const)(
    'preserves successful body and attachment state on recheck failure and queues retry atomically (%s)',
    async (strategy) => {
      const { writer, reader } = await setup(undefined, strategy);
      const claim = await claimed(writer);
      const failed = item({ kind: 'failed', errorCode: 'body_fetch_failed', checkedAtMs: 2000 });
      const incoming = {
        document: { ...failed.document, hasAttachments: null },
        content: { ...failed.content, values: [], bodyFingerprint: null },
      };
      expect(await writer.commitBodyJob(incoming, claim, 2000)).toBe(true);
      const saved = await reader.getDocument('d');
      expect(saved?.content.values).toEqual(item().content.values);
      expect(saved?.content.bodyState.kind).toBe('ready');
      expect(saved?.content.verificationState).toEqual(failed.content.bodyState);
      expect(saved?.document.hasAttachments).toBe(true);
      expect(saved?.document.syncState?.verificationState).toEqual(failed.content.bodyState);
      if (strategy === 'ngram') {
        const query = parseSearchQuery('body:保存済み');
        if (!query.ok) throw new Error('invalid_fixture_query');
        const ids: string[] = [];
        for await (const batch of reader.iterateCandidates(query.value, 'normalized'))
          ids.push(...batch.map((row) => row.document.docId));
        expect(ids).toEqual(['d']);
      }
      expect(await reader.readJobs()).toMatchObject([
        { state: 'retry_wait', claimToken: null, attempts: 1, nextRunAtMs: 302000 },
      ]);
      expect(await reader.status()).toMatchObject({
        readyCount: 1,
        failedCount: 0,
        recheckFailedCount: 1,
      });
      expect(await writer.claimBodyJob(job(), 100_000, 3000)).toBeUndefined();
      const retry = await writer.claimBodyJob(job(), 100_000, 302000);
      if (!retry) throw new Error('retry_missing');
      expect(
        await writer.commitBodyJob(item({ kind: 'ready', indexedAtMs: 303000 }), retry, 303000),
      ).toBe(true);
      expect(await reader.readJobs()).toEqual([]);
      expect((await reader.getDocument('d'))?.content.verificationState).toBeUndefined();
      expect((await reader.status()).recheckFailedCount).toBe(0);
    },
  );
  it('keeps first failure distinct from a successfully cached body', async () => {
    const { writer, reader } = await setup({ kind: 'pending' });
    const claim = await claimed(writer);
    expect(
      await writer.commitBodyJob(
        item({ kind: 'failed', errorCode: 'body_fetch_failed', checkedAtMs: 2000 }),
        claim,
        2000,
      ),
    ).toBe(true);
    expect(await reader.status()).toMatchObject({
      readyCount: 0,
      failedCount: 1,
      recheckFailedCount: 0,
    });
  });
  it('does not consume the failure retry budget when a claim is cancelled', async () => {
    const { writer, reader } = await setup({ kind: 'pending' });
    for (let now = 1000; now < 7000; now += 1000) {
      const claim = await claimed(writer, now);
      expect(claim.attempts).toBe(1);
      await writer.releaseBodyClaim(claim, now + 1);
      expect(await reader.readJobs()).toMatchObject([
        { state: 'queued', attempts: 0, claimToken: null, leaseExpiresAtMs: null },
      ]);
    }
    const claim = await claimed(writer, 7000);
    await writer.commitBodyJob(
      item({ kind: 'failed', errorCode: 'get_full_failed', checkedAtMs: 7001 }),
      claim,
      7001,
    );
    expect(await reader.readJobs()).toMatchObject([{ state: 'retry_wait', attempts: 1 }]);
  });
  it('rejects stale tokens, wrong scope and expired leases; renews only the current claim', async () => {
    const { writer, reader } = await setup();
    const first = await claimed(writer);
    expect(await writer.commitBodyJob(item(), { ...first, claimToken: 'stale' }, 2000)).toBe(false);
    expect(await writer.commitBodyJob(item(), { ...first, scopeRevision: 999 }, 2000)).toBe(false);
    expect(await writer.commitBodyJob(item(), first, 101000)).toBe(false);
    const second = await claimed(writer, 101000);
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(await writer.renewBodyClaim(first, 100_000, 102000)).toBe(false);
    expect(await writer.renewBodyClaim(second, 100_000, 150000)).toBe(true);
    expect(await writer.commitBodyJob(item(), second, 240000)).toBe(true);
    expect(await reader.readJobs()).toEqual([]);
  });
  it('rolls back body, counts and job state when the job write fails', async () => {
    const { writer, reader } = await setup();
    const claim = await claimed(writer);
    const before = await reader.getDocument('d');
    const meta = await reader.readMeta();
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'jobs') throw new Error('storage_injected_failure');
      return key === undefined ? put.call(this, value) : put.call(this, value, key);
    });
    await expect(
      writer.commitBodyJob(
        item({ kind: 'failed', errorCode: 'body_fetch_failed', checkedAtMs: 2000 }),
        claim,
        2000,
      ),
    ).rejects.toThrow('storage_injected_failure');
    expect(await reader.getDocument('d')).toEqual(before);
    expect(await reader.readMeta()).toEqual(meta);
    expect(await reader.readJobs()).toMatchObject([
      { state: 'running', claimToken: claim.claimToken },
    ]);
  });
  it('stops exhausted failures until manual retry and never keeps plaintext for encrypted content', async () => {
    const { writer, reader } = await setup();
    let now = 1000;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const claim = await claimed(writer, now);
      expect(claim.attempts).toBe(attempt);
      expect(
        await writer.commitBodyJob(
          item({ kind: 'failed', errorCode: 'body_fetch_failed', checkedAtMs: now + 1 }),
          claim,
          now + 1,
        ),
      ).toBe(true);
      now = (await reader.readJobs())[0]?.nextRunAtMs ?? now;
    }
    expect((await reader.readJobs())[0]?.state).toBe('failed');
    expect(await writer.claimBodyJob(job(), 100_000, now)).toBeUndefined();
    await writer.resetBodyRetries(now);
    const retry = await claimed(writer, now);
    expect(retry.attempts).toBe(1);
    const encrypted = item({ kind: 'encrypted', checkedAtMs: now + 1 });
    expect(
      await writer.commitBodyJob(
        { ...encrypted, content: { ...encrypted.content, values: [], bodyFingerprint: null } },
        retry,
        now + 1,
      ),
    ).toBe(true);
    expect((await reader.getDocument('d'))?.content.values).toEqual([]);
    expect((await reader.getDocument('d'))?.content.bodyState.kind).toBe('encrypted');
  });
});

it('sends body jobs to SQLite without cloning local batch callbacks', async () => {
  const { writer } = await setup();
  writer.preferSqlite();
  const send = vi.spyOn(sqliteClient, 'callSqlite').mockResolvedValue(['d']);
  const pending = { item: item(), job: job(), stillCurrent: () => true, finish: vi.fn() };
  const saved = await writer.commitBodyJobs([pending]);
  const message = structuredClone(send.mock.calls[0]?.[0]);
  expect(saved.has('d')).toBe(true);
  expect(message).toMatchObject({
    op: 'primaryWrite',
    command: { type: 'bodies', rows: [{ item: pending.item, job: pending.job }] },
  });
});
