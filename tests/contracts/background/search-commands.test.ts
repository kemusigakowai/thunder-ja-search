import { afterEach, expect, it, vi } from 'vitest';
import { registerSearchCommands } from '../../../src/background/search-commands';

afterEach(() => vi.unstubAllGlobals());

function register() {
  const url = 'moz-extension://test/search.html';
  const command =
    vi.fn<
      (
        command: (
          name: string,
          tab?: { id: number; windowId?: number; type: string },
        ) => Promise<void> | void,
      ) => void
    >();
  const click = vi.fn<(action: (tab: { windowId: number }) => Promise<void>) => void>();
  const query = vi.fn(async (): Promise<{ id: number; windowId?: number; url?: string }[]> => []);
  const contexts = vi.fn(
    async (_filter: {
      windowIds?: number[];
      frameIds: number[];
    }): Promise<{ tabId: number; windowId?: number; documentUrl: string }[]> => [],
  );
  const update = vi.fn(async () => ({}));
  const create = vi.fn(async () => ({}));
  const get = vi.fn(async () => ({ displayedFolder: { id: '仕事/#& 見積' } }));
  const windowGet = vi.fn(async (_id: number) => ({ type: 'normal' }));
  const focus = vi.fn(async () => ({}));
  vi.stubGlobal('messenger', {
    windows: { get: windowGet, update: focus },
    runtime: { getURL: () => url, getContexts: contexts },
    tabs: { query, create, update },
    commands: { onCommand: { addListener: command } },
    action: { onClicked: { addListener: click } },
    mailTabs: { get },
  });
  registerSearchCommands();
  const run = command.mock.calls[0]?.[0];
  const resume = click.mock.calls[0]?.[0];
  if (!run || !resume) throw new Error('missing listeners');
  return { url, get, windowGet, focus, contexts, run, resume, query, update, create };
}

it('opens the folder shortcut in the invoking window using an opaque folder ID', async () => {
  const api = register();
  await api.run('search-current-folder', { type: 'mail', id: 27, windowId: 7 });
  expect(api.get).toHaveBeenCalledWith(27);
  expect(api.query).toHaveBeenCalledWith({ windowId: 7 });
  expect(api.create).toHaveBeenCalledWith({
    url: api.url + '#' + new URLSearchParams({ folder: '仕事/#& 見積' }),
    windowId: 7,
  });
});

it('reuses its own search page for the folder shortcut even without tabs permission', async () => {
  const api = register();
  api.contexts.mockResolvedValue([
    { tabId: 44, documentUrl: 'moz-extension://test/options.html' },
    { tabId: 49, documentUrl: api.url },
  ]);
  await api.run('search-current-folder', { type: 'mail', id: 27, windowId: 7 });
  expect(api.contexts).toHaveBeenCalledWith({ windowIds: [7], frameIds: [0] });
  expect(api.update).toHaveBeenCalledWith(49, {
    active: true,
    url: api.url + '#' + new URLSearchParams({ folder: '仕事/#& 見積' }),
  });
  await api.resume({ windowId: 7 });
  expect(api.update).toHaveBeenLastCalledWith(49, { active: true });
  expect(api.create).not.toHaveBeenCalled();
});

it.each(['messageDisplay', 'calendar', 'content', undefined])(
  'opens or resumes without a folder for %s',
  async (type) => {
    const api = register();
    const tab = type ? { id: 27, type, windowId: 7 } : undefined;
    await api.run('search-current-folder', tab);
    expect(api.create).toHaveBeenCalledWith(
      type ? { url: api.url, windowId: 7 } : { url: api.url },
    );
    api.query.mockResolvedValue([{ id: 44, windowId: 7, url: api.url + '#folder=saved' }]);
    await api.run('search-current-folder', tab);
    expect(api.update).toHaveBeenCalledWith(44, { active: true });
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
  },
);
it.each(['non-normal', 'create failure'])(
  'focuses an existing main-window search after %s',
  async (reason) => {
    const api = register();
    if (reason === 'non-normal')
      api.windowGet.mockImplementation(async (id) => ({
        type: id === 7 ? 'messageDisplay' : 'normal',
      }));
    else api.create.mockRejectedValueOnce(Error('window closed'));
    api.contexts.mockImplementation(async (filter) => {
      return filter?.windowIds
        ? []
        : [{ tabId: 53, windowId: 5, documentUrl: api.url + '#folder=saved' }];
    });
    await api.run('search-current-folder', { type: 'messageDisplay', id: 27, windowId: 7 });
    expect(api.update).toHaveBeenCalledWith(53, { active: true });
    expect(api.focus).toHaveBeenCalledWith(5, { focused: true });
    expect(api.create).toHaveBeenCalledTimes(reason === 'non-normal' ? 0 : 1);
  },
);
it('creates without a window ID if the requested window rejects the tab and no search is open', async () => {
  const api = register();
  api.create.mockRejectedValueOnce(Error('no tab bar'));
  await api.run('search-current-folder', { type: 'calendar', id: 4, windowId: 9 });
  expect(api.create.mock.calls).toEqual([[{ url: api.url, windowId: 9 }], [{ url: api.url }]]);
});
