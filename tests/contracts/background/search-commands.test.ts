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
          tab: { id: number; windowId: number; type: string },
        ) => Promise<void> | void,
      ) => void
    >();
  const click = vi.fn<(action: (tab: { windowId: number }) => Promise<void>) => void>();
  const query = vi.fn(async (): Promise<{ id: number; url?: string }[]> => []);
  const contexts = vi.fn(async (): Promise<{ tabId: number; documentUrl: string }[]> => []);
  const update = vi.fn(async () => ({}));
  const create = vi.fn(async () => ({}));
  const get = vi.fn(async () => ({ displayedFolder: { id: '仕事/#& 見積' } }));
  vi.stubGlobal('messenger', {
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
  return { url, get, contexts, run, resume, query, update, create };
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
