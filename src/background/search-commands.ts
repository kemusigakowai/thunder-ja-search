const openingSearch = new Map<number, Promise<void>>();
async function normalWindow(windowId?: number) {
  if (windowId === undefined || !messenger.windows?.get) return true;
  return (await messenger.windows.get(windowId).catch(() => undefined))?.type === 'normal';
}

async function activateSearch(url: string, folderUrl: string | undefined, windowId?: number) {
  if (!messenger.tabs.update) return false;
  const tabs = await messenger.tabs
    .query?.(windowId === undefined ? {} : { windowId })
    .catch(() => []);
  const known = new Map<number, number | undefined>();
  for (const tab of tabs ?? []) {
    if (tab.url?.split('#')[0] === url) known.set(tab.id, tab.windowId ?? windowId);
  }
  // Without the tabs permission Thunderbird may omit tab.url. Top-level
  // extension contexts still identify our own search pages.
  const activate = async (id: number, target?: number) => {
    if (windowId === undefined && !(await normalWindow(target))) return false;
    try {
      await messenger.tabs.update?.(id, { active: true, ...(folderUrl ? { url: folderUrl } : {}) });
    } catch {
      return false;
    }
    if (windowId === undefined && target !== undefined)
      await messenger.windows?.update?.(target, { focused: true }).catch(() => undefined);
    return true;
  };
  for (const [id, target] of known) if (await activate(id, target)) return true;
  const contexts = await messenger.runtime
    .getContexts?.({
      ...(windowId === undefined ? {} : { windowIds: [windowId] }),
      frameIds: [0],
    })
    .catch(() => []);
  for (const ctx of contexts ?? []) {
    if (
      ctx.tabId >= 0 &&
      !known.has(ctx.tabId) &&
      ctx.documentUrl?.split('#')[0] === url &&
      (await activate(ctx.tabId, ctx.windowId ?? windowId))
    )
      return true;
  }
  return false;
}

async function openSearch(windowId?: number, folderId?: string): Promise<void> {
  const url = messenger.runtime.getURL('search.html');
  const folderUrl =
    folderId === undefined ? undefined : url + '#' + new URLSearchParams({ folder: folderId });
  const launchUrl = folderUrl ?? url;
  if (windowId !== undefined && (await normalWindow(windowId))) {
    if (await activateSearch(url, folderUrl, windowId)) return;
    try {
      await messenger.tabs.create({ url: launchUrl, windowId });
      return;
    } catch {
      // A message window may reject a new tab, or the invoking window closed.
    }
  }
  if (!(await activateSearch(url, folderUrl))) await messenger.tabs.create({ url: launchUrl });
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

// A restored tab and its dedicated worker can outlive their extension context.
// getContexts() for the new background does not include those old documents.
export async function reloadSearchTabs(): Promise<void> {
  const tabs = messenger.tabs;
  if (!tabs?.query || !tabs.reload) return;
  const url = messenger.runtime.getURL('search.html');
  const open = await tabs.query({}).catch(() => []);
  await Promise.allSettled(
    open
      .filter((tab) => tab.url?.split('#')[0] === url)
      .map((tab) => tabs.reload?.(tab.id, { bypassCache: true })),
  );
}

export function registerSearchCommands(): void {
  messenger.action.onClicked.addListener((tab) => launchSearch(tab?.windowId));
  messenger.commands.onCommand.addListener((command, tab) => {
    if (command === 'search-current-folder')
      return launchSearch(tab?.windowId, tab?.type === 'mail' ? tab.id : undefined);
  });
}
