import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { IndexDatabase } from '../../../src/storage/index-database';
import { IndexMutationWriter } from '../../../src/storage/index-mutation-writer';
import { RuntimeRouter } from '../../../src/background/runtime-router';
import { IndexCoordinator } from '../../../src/services/index-coordinator';
import type {
  ApiFolder,
  ApiMessageList,
  ExtensionSender,
} from '../../../src/thunderbird/api-types';

function event<T extends (...args: never[]) => unknown>() {
  let registered: T | undefined;
  return {
    addListener: vi.fn((listener: T) => {
      registered = listener;
    }),
    get listener(): T {
      if (!registered) throw new Error('listener_missing');
      return registered;
    },
  };
}

it('resumes cached rebuilding and reloads only surviving search tabs on update', async () => {
  const db = await new IndexDatabase('background-lifecycle-test').open();
  const writer = new IndexMutationWriter(db);
  await writer.setIndexStrategy('ngram');
  await writer.beginPostingsRebuild();
  vi.spyOn(IndexDatabase.prototype, 'open').mockResolvedValue(db);
  const start = vi.spyOn(IndexCoordinator.prototype, 'start').mockImplementation(() => undefined);
  const reconcile = vi.spyOn(RuntimeRouter.prototype, 'reconcile');
  const installed =
    event<(details: { reason: string; previousVersion?: string }) => Promise<void>>();
  const startup = event<() => void>();
  const newMail = event<(folder: ApiFolder, list: ApiMessageList) => Promise<void>>();
  const message = event<(input: unknown, sender: ExtensionSender) => Promise<unknown>>();
  const reload = vi.fn(async (_id: number) => {}).mockRejectedValueOnce(Error('closed'));
  const query = vi.fn(async () => [
    { id: 1, url: 'moz-extension://test/search.html#folder=work' },
    { id: 2, url: 'moz-extension://test/options.html' },
    { id: 3, url: 'moz-extension://other/search.html' },
    { id: 4 },
    { id: 5, url: 'moz-extension://test/search.html' },
  ]);
  vi.stubGlobal('messenger', {
    tabs: { query, reload },
    runtime: {
      id: 'extension-id',
      getURL: (path: string) => `moz-extension://test/${path}`,
      onMessage: message,
      onStartup: startup,
      onInstalled: installed,
    },
    action: { onClicked: event() },
    commands: { onCommand: event() },
    messages: {
      onNewMailReceived: newMail,
      onMoved: event(),
      onCopied: event(),
      onDeleted: event(),
      onUpdated: event(),
    },
    folders: { onRenamed: event(), onMoved: event(), onDeleted: event() },
    permissions: {
      onRemoved: event(),
      onAdded: event(),
      contains: vi.fn(async () => false),
    },
    storage: { local: { get: vi.fn(async () => ({})) } },
    alarms: { onAlarm: event(), create: vi.fn() },
  });
  try {
    await import('../../../src/background/main');
    await installed.listener({ reason: 'update', previousVersion: '0.18.1' });
    expect(reload.mock.calls).toEqual([
      [1, { bypassCache: true }],
      [5, { bypassCache: true }],
    ]);
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledWith(undefined, false));
    // 最初の起動も、作成途中の索引だけを処理して同期を省略しない。
    expect(start.mock.calls[0]).toEqual([]);
    startup.listener();
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2));
    await message.listener(
      { version: 1, requestId: 'status', type: 'index.status', payload: {} },
      {
        id: 'extension-id',
        url: 'moz-extension://test/options.html',
      },
    );
    expect(start.mock.calls.every((args) => args.length === 0 || args[0] === undefined)).toBe(true);
    await installed.listener({ reason: 'install' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(newMail.addListener).toHaveBeenCalledWith(expect.any(Function), true);
    const folder = {
      id: 'archive',
      accountId: 'work',
      path: '/Archive',
      name: 'Archive',
      specialUse: ['archives'],
    };
    const selected = { ...folder, folderKey: folder.id, accountName: 'Work', isSelected: true };
    await writer.replaceScope([selected]);
    start.mockClear();
    const header = {
      id: 10,
      author: '',
      recipients: [],
      subject: '',
      read: false,
      flagged: false,
      folder,
    };
    const list = { id: null, messages: [header] };
    await newMail.listener(folder, list);
    expect(start.mock.calls).toEqual([[[folder.id], true, true, list.messages]]);
    await writer.replaceScope([{ ...selected, isSelected: false }]);
    start.mockClear();
    await newMail.listener(folder, list);
    expect(start).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    db.close();
  }
});
