import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, StoredDocument } from '../../../src/domain/models';
import type { ApiHeader, ThunderbirdApi } from '../../../src/thunderbird/api-types';
import { ThunderbirdGateway } from '../../../src/thunderbird/thunderbird-gateway';
import { MessageResolver } from '../../../src/services/message-resolver';

function header(id: number, messageId?: string): ApiHeader {
  return {
    id,
    folder: { id: 'folder-a', accountId: 'account-a', path: '/a', name: 'a' },
    date: new Date('2026-01-01T00:00:00Z'),
    author: 'sender@example.test',
    recipients: [],
    subject: `subject-${id}`,
    ...(messageId === undefined ? {} : { headerMessageId: messageId }),
    size: 10,
    read: false,
    flagged: false,
  };
}

async function stored(saved: ApiHeader, messageId: string | null): Promise<StoredDocument> {
  const fingerprint = await new ThunderbirdGateway().headerFingerprint(saved);
  const document: DocumentRecord = {
    docId: 'doc-a',
    docNo: 1,
    folderKey: 'folder-a',
    version: 1,
    headerMessageId: messageId,
    sentAtMs: saved.date?.getTime() ?? null,
    subject: saved.subject,
    fromValues: [],
    toValues: [],
    sizeBytes: saved.size ?? null,
    isRead: false,
    isFlagged: false,
    hasAttachments: null,
    headerFingerprint: fingerprint,
  };
  return {
    document,
    content: {
      generation: 1,
      docNo: 1,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [],
      bodyState: { kind: 'pending' },
      bodyFingerprint: null,
    },
  };
}

function reader(item: StoredDocument) {
  return {
    getDocument: vi.fn(async () => item),
    readMeta: vi.fn(async () => ({ contentLevel: 'body' })),
    readScope: vi.fn(async () => [{ folderKey: 'folder-a', isSelected: true }]),
  } as never;
}

function installMessenger(
  item: ApiHeader,
  options: {
    query?: () => Promise<unknown>;
    list?: () => Promise<unknown>;
    continueList?: () => Promise<unknown>;
  } = {},
) {
  const api = {
    messages: {
      query: vi.fn(options.query ?? (async () => ({ id: null, messages: [item] }))),
      list: vi.fn(options.list ?? (async () => ({ id: null, messages: [item] }))),
      continueList: vi.fn(options.continueList ?? (async () => ({ id: null, messages: [] }))),
      abortList: vi.fn(async () => undefined),
      get: vi.fn(async () => item),
    },
    messageDisplay: { open: vi.fn(async () => undefined) },
  } as unknown as ThunderbirdApi;
  vi.stubGlobal('messenger', api);
  return api;
}

describe('MessageResolver acceleration', () => {
  it('opens the verified folder match if the Message-ID query is empty', async () => {
    const saved = header(71, '<delayed@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved, { query: async () => ({ id: null, messages: [] }) });
    expect(await new MessageResolver(reader(item)).open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.list).toHaveBeenCalledWith('folder-a');
  });

  it('uses the exact Message-ID query, follows pages, and reuses a verified cache', async () => {
    const saved = header(10, '<same@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved, {
      query: async () => ({ id: 'query-1', messages: [] }),
      continueList: async () => ({ id: null, messages: [saved] }),
    });
    const resolver = new MessageResolver(reader(item));

    expect(await resolver.open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.query).toHaveBeenCalledWith({
      folderId: 'folder-a',
      headerMessageId: '<same@example.test>',
      includeSubFolders: false,
    });
    expect(api.messages.list).not.toHaveBeenCalled();
    expect(api.messages.continueList).toHaveBeenCalledWith('query-1');
    expect(api.messages.abortList).not.toHaveBeenCalled();

    if (!api.messages.query) throw new Error('query_missing');
    vi.mocked(api.messages.query).mockRejectedValue(new Error('query should be cached'));
    expect(await resolver.open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.get).toHaveBeenCalledTimes(2);
  });

  it('narrows by date when Message-ID is missing and verifies every returned candidate', async () => {
    const saved = header(11);
    const item = await stored(saved, null);
    const api = installMessenger(saved, {
      query: async () => ({ id: 'next', messages: [{ ...saved, id: 12, subject: 'other' }] }),
      continueList: async () => ({ id: null, messages: [saved] }),
    });
    expect(await new MessageResolver(reader(item)).open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.query).toHaveBeenCalledWith({
      folderId: 'folder-a',
      includeSubFolders: false,
      fromDate: new Date('2025-12-31T23:59:59Z'),
      toDate: new Date('2026-01-01T00:00:01Z'),
    });
    expect(api.messages.list).not.toHaveBeenCalled();
    expect(api.messageDisplay.open).toHaveBeenCalledWith({ messageId: 11, location: 'tab' });
    if (!api.messages.query) throw new Error('query_missing');
    vi.mocked(api.messages.query).mockResolvedValue({ id: null, messages: [] });
    expect(await new MessageResolver(reader(item)).open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.list).toHaveBeenCalledWith('folder-a');
  });

  it('falls back when query is unsupported', async () => {
    const saved = header(12, '<unsupported@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved, {
      query: async () => Promise.reject(new Error('unsupported')),
    });
    expect(await new MessageResolver(reader(item)).open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.list).toHaveBeenCalledWith('folder-a');
  });

  it('drops a stale cache and resolves again after a transient get failure', async () => {
    const saved = header(13, '<stale@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved);
    const resolver = new MessageResolver(reader(item));
    expect(await resolver.open('doc-a')).toEqual({ kind: 'opened' });
    vi.mocked(api.messages.get).mockRejectedValueOnce(new Error('stale id'));
    expect(await resolver.open('doc-a')).toEqual({ kind: 'opened' });
    expect(api.messages.query).toHaveBeenCalledTimes(2);
  });
  it('preserves ambiguity for identical headers instead of opening the first duplicate', async () => {
    const saved = header(20, '<duplicate@example.test>');
    const duplicate = { ...saved, id: 21 };
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved, {
      query: async () => ({ id: null, messages: [saved, duplicate] }),
    });
    const result = await new MessageResolver(reader(item)).open('doc-a');
    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') throw new Error('expected_ambiguity');
    expect(result.candidates).toHaveLength(2);
    expect(api.messageDisplay.open).not.toHaveBeenCalled();
  });

  it('rejects same Message-ID with a different fingerprint and invalidates stale cached headers', async () => {
    const saved = header(30, '<same@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved);
    const resolver = new MessageResolver(reader(item));
    expect(await resolver.open('doc-a')).toEqual({ kind: 'opened' });
    const changed = { ...saved, subject: 'changed synthetic subject' };
    vi.mocked(api.messages.get).mockResolvedValue(changed);
    if (!api.messages.query) throw new Error('query_missing');
    vi.mocked(api.messages.query).mockResolvedValue({ id: null, messages: [changed] });
    expect(await resolver.open('doc-a')).toEqual({ kind: 'missing' });
    expect(api.messages.query).toHaveBeenCalledTimes(2);
    expect(api.messageDisplay.open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['moved folder', { folder: { id: 'folder-b', accountId: 'acc', path: '/B', name: 'B' } }],
    ['reused API ID with different subject', { subject: 'Different mail now uses this ID' }],
  ] as const)('rejects a listed message whose current get() has %s', async (_label, patch) => {
    const saved = header(31, '<stale-list@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved);
    vi.mocked(api.messages.get).mockResolvedValue({ ...saved, ...patch });
    expect(await new MessageResolver(reader(item)).open('doc-a')).toEqual({ kind: 'missing' });
    expect(api.messageDisplay.open).not.toHaveBeenCalled();
  });

  it('does not auto-open or cache an unverified duplicate candidate when another fails fingerprint match', async () => {
    const saved = header(40, '<dup-unverified@example.test>');
    const duplicate = { ...saved, id: 41 };
    const base = await stored(saved, saved.headerMessageId ?? null);
    const item: StoredDocument = {
      ...base,
      content: {
        ...base.content,
        bodyState: { kind: 'ready', indexedAtMs: 1 },
        bodyFingerprint: 'expected-fingerprint',
      },
    };
    const api = installMessenger(saved, {
      query: async () => ({ id: null, messages: [saved, duplicate] }),
    });
    api.messages.getFull = vi.fn(async (id: number) => {
      if (id === 40) {
        return {
          contentType: 'text/plain',
          body: 'mismatched body text',
        };
      }
      throw new Error('temporary_fetch_failure');
    }) as never;

    const resolver = new MessageResolver(reader(item));
    const result = await resolver.open('doc-a');
    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') throw new Error('expected_ambiguity');
    expect(result.candidates).toHaveLength(1);
    expect(api.messageDisplay.open).not.toHaveBeenCalled();

    // Selecting the unverified candidate opens it but does not populate verifiedCache.
    expect(await resolver.open('doc-a', result.candidates[0]?.selectionToken)).toEqual({
      kind: 'opened',
    });
    expect(api.messageDisplay.open).toHaveBeenCalledTimes(1);
    expect((await resolver.open('doc-a')).kind).toBe('ambiguous');
  });

  it('aborts opening if the folder is removed from scope before display', async () => {
    const saved = header(42, '<scope-race@example.test>');
    const item = await stored(saved, saved.headerMessageId ?? null);
    const api = installMessenger(saved);
    const mockReader = {
      getDocument: vi.fn(async () => item),
      readMeta: vi.fn(async () => ({ contentLevel: 'body' })),
      readScope: vi
        .fn()
        .mockResolvedValueOnce([{ folderKey: 'folder-a', isSelected: true }])
        .mockResolvedValue([{ folderKey: 'folder-a', isSelected: false }]),
    } as never;

    expect(await new MessageResolver(mockReader).open('doc-a')).toEqual({ kind: 'missing' });
    expect(api.messageDisplay.open).not.toHaveBeenCalled();
  });
});
