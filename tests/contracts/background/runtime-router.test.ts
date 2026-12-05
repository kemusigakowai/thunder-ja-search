import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeRouter } from '../../../src/background/runtime-router';
import type { IndexCoordinator } from '../../../src/services/index-coordinator';
import type { ContactIndexer } from '../../../src/services/contact-indexer';
import type { MessageResolver } from '../../../src/services/message-resolver';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { IndexedDbIndexReader } from '../../../src/storage/legacy-idb/indexed-db-index-reader';
import type { StoredDocument } from '../../../src/domain/models';

let sequence = 0;
const openDatabases: { name: string; db: IDBDatabase }[] = [];

function databaseName(): string {
  sequence += 1;
  return `runtime-router-contract-${sequence}`;
}

function storedDocument(): StoredDocument {
  return {
    document: {
      docId: 'router-doc-1',
      docNo: 1,
      folderKey: 'folder-1',
      version: 1,
      headerMessageId: null,
      sentAtMs: 1,
      subject: 'synthetic subject',
      fromValues: [],
      toValues: [],
      sizeBytes: null,
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      headerFingerprint: 'synthetic fingerprint',
    },
    content: {
      generation: 1,
      docNo: 1,
      normalizationVersion: 1,
      extractionVersion: 1,
      values: [
        {
          field: 'body',
          valueId: 'body:1',
          literalText: 'synthetic body',
          normalizedText: 'synthetic body',
        },
      ],
      bodyState: { kind: 'ready', indexedAtMs: 1 },
      bodyFingerprint: null,
    },
  };
}

function request(type: string, payload: Record<string, unknown>): Record<string, unknown> {
  return { version: 1, requestId: `request-${type}`, type, payload };
}

function validSender(): { id: string; url: string } {
  return { id: 'extension-id', url: 'moz-extension://test/options.html' };
}

function installMessenger(): void {
  let stored: Record<string, unknown> = { settings: { mode: 'normalized', useContacts: false } };
  vi.stubGlobal('messenger', {
    runtime: {
      id: 'extension-id',
      getURL: (path: string) => `moz-extension://test/${path}`,
    },
    storage: {
      local: {
        get: vi.fn(async () => stored),
        set: vi.fn(async (value: Record<string, unknown>) => {
          stored = { ...stored, ...value };
        }),
      },
    },
    permissions: { contains: vi.fn(async () => false) },
    accounts: { list: vi.fn(async () => []) },
    folders: {},
    messages: {},
    messengerUtilities: {},
  });
}

async function setup(
  resolver: Pick<MessageResolver, 'open'> = {
    open: async () => ({ kind: 'missing' }),
  },
): Promise<{
  reader: IndexedDbIndexReader;
  writer: IndexMutationWriter;
  router: RuntimeRouter;
  coordinator: {
    stop: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
  };
}> {
  installMessenger();
  const name = databaseName();
  const db = await new IndexDatabase(name).open();
  openDatabases.push({ name, db });
  const writer = new IndexMutationWriter(db);
  const reader = new IndexedDbIndexReader(db);
  await writer.upsert(storedDocument());
  const coordinator = {
    noteFolderChange: vi.fn(),
    stop: vi.fn(async () => undefined),
    start: vi.fn(() => undefined),
  };
  const contacts = { clear: vi.fn(async () => ({ contactCount: 0 })) };
  const router = new RuntimeRouter(
    reader,
    writer,
    coordinator as unknown as IndexCoordinator,
    contacts as unknown as ContactIndexer,
    resolver as unknown as MessageResolver,
  );
  return { reader, writer, router, coordinator };
}

async function removeDatabase(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('delete_failed'));
  });
}

afterEach(async () => {
  for (const { name, db } of openDatabases.splice(0)) {
    db.close();
    await removeDatabase(name);
  }
  vi.unstubAllGlobals();
});

describe('RuntimeRouter settings contracts', () => {
  it('serves index status while a verified message window is waiting to load', async () => {
    let finishDisplay: (() => void) | undefined;
    const display = new Promise<void>((resolve) => {
      finishDisplay = resolve;
    });
    const { router } = await setup({
      async open(_docId, _token, displayStarted) {
        displayStarted?.();
        await display;
        return { kind: 'opened' };
      },
    });
    const open = router.handle(request('message.open', { docId: 'router-doc-1' }), validSender());
    try {
      await expect(
        router.handle(request('index.status', {}), validSender()),
      ).resolves.toHaveProperty('ok', true);
    } finally {
      finishDisplay?.();
    }
    await expect(open).resolves.toEqual({ ok: true, value: { kind: 'opened' } });
  });

  it('includes attachment counts in the requested settings status only for files indexing', async () => {
    const { router, writer } = await setup();
    await writer.replaceScope([], 'files');
    const payload = { includeFileCoverage: true };
    const counted = await router.handle(request('index.status', payload), validSender());
    expect(counted).toMatchObject({
      ok: true,
      value: { fileCoverage: { checked: 0, pending: 0, partial: 0 } },
    });
    const plain = await router.handle(request('index.status', {}), validSender());
    expect(plain).not.toHaveProperty('value.fileCoverage');
    await writer.replaceScope([], 'body');
    const bodies = await router.handle(request('index.status', payload), validSender());
    expect(bodies).not.toHaveProperty('value.fileCoverage');
  });

  it('rejects an outdated folder selection before changing the scope', async () => {
    const { router, coordinator } = await setup();
    const result = await router.handle(
      request('scope.replace', { folderKeys: [], expectedFolderKeys: ['previous-folder'] }),
      validSender(),
    );
    expect(result).toEqual({ ok: false, error: { code: 'scope_changed' } });
    expect(coordinator.stop).not.toHaveBeenCalled();
  });

  it('persists valid search checkbox defaults and rejects malformed updates', async () => {
    const { router } = await setup();
    const save = (payload: Record<string, unknown>) =>
      router.handle(
        request('settings.update', { mode: 'normalized', useContacts: false, ...payload }),
        validSender(),
      );
    const flags = {
      defaultExcludeQuotes: true,
      defaultExcludeSignatures: false,
      defaultUseRomaji: true,
    };
    await expect(save(flags)).resolves.toMatchObject({ ok: true, value: flags });
    expect(messenger.storage.local.set).toHaveBeenCalledWith({
      settings: expect.objectContaining(flags),
    });
    await expect(save({ defaultExcludeQuotes: 'true' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('merges concurrent changes from independently opened settings tabs', async () => {
    const { router } = await setup();
    const save = (patch: Record<string, unknown>) =>
      router.handle(request('settings.update', patch), validSender());
    await Promise.all([
      save({ defaultExcludeQuotes: true }),
      save({ defaultExcludeSignatures: true }),
    ]);
    expect(await router.settings()).toMatchObject({
      defaultExcludeQuotes: true,
      defaultExcludeSignatures: true,
    });
    await expect(save({})).resolves.toMatchObject({ ok: false });
  });

  it('revokes address books while preserving a pending settings save', async () => {
    const { router } = await setup();
    let storage: Record<string, unknown> = { settings: { mode: 'normalized', useContacts: true } };
    vi.mocked(messenger.permissions.contains).mockResolvedValue(true);
    vi.mocked(messenger.storage.local.get).mockImplementation(async () => storage);
    let finishSave!: () => void;
    const block = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    vi.mocked(messenger.storage.local.set).mockImplementation(async (value) => {
      await block;
      storage = { ...storage, ...value };
    });
    const save = router.handle(
      request('settings.update', { defaultExcludeQuotes: true }),
      validSender(),
    );
    await vi.waitFor(() => expect(messenger.storage.local.set).toHaveBeenCalledOnce());
    vi.mocked(messenger.permissions.contains).mockResolvedValue(false);
    const revoke = router.revokeContacts();
    expect(router.contacts.clear).toHaveBeenCalledOnce();
    finishSave();
    await Promise.all([save, revoke]);
    expect(storage.settings).toMatchObject({ defaultExcludeQuotes: true, useContacts: false });
  });

  it('uses automatic ngram indexing for legacy settings', async () => {
    const { router } = await setup();
    await expect(router.settings()).resolves.toMatchObject({
      mode: 'normalized',
      indexStrategy: 'ngram',
      useContacts: false,
    });
  });

  it('preserves cached content and leaves automatic indexing running when saving settings', async () => {
    const { reader, router, coordinator } = await setup();
    const response = await router.handle(
      request('settings.update', {
        mode: 'normalized',
        indexStrategy: 'ngram',
        useContacts: false,
      }),
      validSender(),
    );
    expect(response).toMatchObject({ ok: true, value: { indexStrategy: 'ngram' } });
    expect(coordinator.stop).not.toHaveBeenCalled();
    expect(coordinator.start).not.toHaveBeenCalled();
    expect((await reader.readMeta()).isPaused).toBe(false);
    expect((await reader.readMeta()).indexStrategy).toBe('text');
    expect(await reader.getDocument('router-doc-1')).toBeDefined();
  });

  it('keeps a paused index paused during a strategy switch', async () => {
    const { reader, writer, router, coordinator } = await setup();
    await writer.setPaused(true);
    const response = await router.handle(
      request('settings.update', {
        mode: 'normalized',
        indexStrategy: 'ngram',
        useContacts: false,
      }),
      validSender(),
    );
    expect(response).toMatchObject({ ok: true });
    expect(coordinator.stop).not.toHaveBeenCalled();
    expect(coordinator.start).not.toHaveBeenCalled();
    expect((await reader.readMeta()).isPaused).toBe(true);
  });

  it('rejects an invalid strategy without changing the current meta', async () => {
    const { reader, router, coordinator } = await setup();
    const before = await reader.readMeta();
    const response = await router.handle(
      request('settings.update', {
        mode: 'normalized',
        indexStrategy: 'invalid',
        useContacts: false,
      }),
      validSender(),
    );
    expect(response).toEqual({ ok: false, error: { code: 'invalid_request' } });
    expect(await reader.readMeta()).toEqual(before);
    expect(coordinator.stop).not.toHaveBeenCalled();
  });

  it('reserves index management and alias removal for the options page', async () => {
    const { reader, router } = await setup();
    const sender = { ...validSender(), url: 'moz-extension://test/search.html' };
    const alias = { kind: 'address', target: 'example@example.test', reading: 'れい' };
    const reply = (type: string, payload: Record<string, unknown>) =>
      router.handle(request(type, payload), sender);
    expect(await reply('aliases.change', { ...alias, remove: false })).toMatchObject({ ok: true });
    for (const attempted of [
      reply('index.clear', {}),
      reply('aliases.change', { ...alias, remove: true }),
      reply('scope.replace', { folderKeys: [] }),
    ])
      expect(await attempted).toMatchObject({ ok: false, error: { code: 'invalid_sender' } });
    expect(await reader.getDocument('router-doc-1')).toBeDefined();
    expect(await reader.readAliases()).toHaveLength(1);
  });

  it('rejects a non-extension sender before dispatching index.clear', async () => {
    const { reader, router } = await setup();
    const before = await reader.readMeta();
    const response = await router.handle(request('index.clear', {}), {
      id: 'other-extension',
      url: 'moz-extension://test/options.html',
    });
    expect(response).toEqual({ ok: false, error: { code: 'invalid_sender' } });
    expect(await reader.readMeta()).toEqual(before);
    expect(await reader.getDocument('router-doc-1')).toBeDefined();
  });

  it('skips accounts.list when app.initialize is called with refreshFolders: false', async () => {
    const { router } = await setup();
    const listAccounts = messenger.accounts.list as ReturnType<typeof vi.fn>;
    listAccounts.mockClear();

    const pollResponse = await router.handle(
      request('app.initialize', { refreshFolders: false }),
      validSender(),
    );
    expect(pollResponse).toMatchObject({ ok: true });
    expect(listAccounts).not.toHaveBeenCalled();

    const initResponse = await router.handle(request('app.initialize', {}), validSender());
    expect(initResponse).toMatchObject({ ok: true });
    expect(listAccounts).toHaveBeenCalledTimes(1);
  });
});
