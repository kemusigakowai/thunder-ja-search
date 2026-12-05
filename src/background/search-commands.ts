const openingSearch = new Map<number, Promise<void>>();
async function openSearch(windowId?: number, folderId?: string): Promise<void> {
  const url = messenger.runtime.getURL('search.html');
  const launchUrl =
    folderId === undefined ? url : url + '#' + new URLSearchParams({ folder: folderId });
  if (windowId !== undefined && messenger.tabs.update) {
    const tabs = await messenger.tabs.query?.({ windowId });
    let id = tabs?.find((tab) => tab.url?.split('#')[0] === url)?.id;
    if (id === undefined) {
      const contexts = await messenger.runtime
        .getContexts?.({ windowIds: [windowId], frameIds: [0] })
        .catch(() => []);
      id = contexts?.find(
        (context) => context.tabId >= 0 && context.documentUrl?.split('#')[0] === url,
      )?.tabId;
    }
    if (id !== undefined) {
      try {
        await messenger.tabs.update(id, {
          active: true,
          ...(folderId === undefined ? {} : { url: launchUrl }),
        });
        return;
      } catch {
        /* The user closed the tab. */
      }
    }
  }
  await messenger.tabs.create({ url: launchUrl, ...(windowId === undefined ? {} : { windowId }) });
}
function launchSearch(windowId: number | undefined, fromMailTabId?: number): Promise<void> {
  const key = windowId ?? -1;
  const previous = openingSearch.get(key);
  // Toolbar repeats are idempotent; a folder shortcut carries a new search scope.
  if (previous && fromMailTabId === undefined) return previous;
  const operation = (previous ?? Promise.resolve())
    .then(async () => {
      const folderId =
        fromMailTabId === undefined
          ? undefined
          : ((await messenger.mailTabs.get(fromMailTabId).catch(() => undefined))?.displayedFolder
              ?.id ?? '');
      await openSearch(windowId, folderId);
    })
    .catch(() => undefined)
    .finally(() => {
      if (openingSearch.get(key) === operation) openingSearch.delete(key);
    });
  openingSearch.set(key, operation);
  return operation;
}
export function registerSearchCommands(): void {
  messenger.action.onClicked.addListener((tab) => launchSearch(tab?.windowId));
  messenger.commands.onCommand.addListener((command, tab) => {
    if (command === 'search-current-folder' && tab?.type === 'mail')
      return launchSearch(tab.windowId, tab.id);
  });
}
