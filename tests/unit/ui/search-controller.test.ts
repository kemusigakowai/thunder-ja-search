// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":false,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localized } from './localized';
import { SearchPageController } from '../../../src/ui/search/search-page-controller';
import { RuntimeClient } from '../../../src/ui/shared/runtime-client';
import { decodeSearchPage, isObject } from '../../../src/ui/shared/view-models';
import type { IndexStatus } from '../../../src/ui/shared/view-models';
import {
  FakeWorker,
  cleanupControllers,
  controllers,
  editCondition,
  element,
  mountOptions,
  mountSearch,
  page,
  searchHtml,
  status,
} from './controller-harness';

afterEach(cleanupControllers);

describe('SearchPageController DOM contracts', () => {
  it('applies saved defaults to a new search and keeps manual overrides within the tab', async () => {
    const { api, controller: options } = await mountOptions();
    const optionIds = ['exclude-quotes', 'exclude-signatures', 'use-romaji'];
    for (const id of optionIds) {
      const box = element('default-' + id, HTMLInputElement);
      expect(box.checked).toBe(false);
      box.click();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(api.requests.filter((r) => r.type === 'settings.update').map((r) => r.payload)).toEqual([
      { defaultExcludeQuotes: true },
      { defaultExcludeSignatures: true },
      { defaultUseRomaji: true },
    ]);
    options.dispose();
    async function openTab() {
      document.documentElement.innerHTML = searchHtml;
      const controller = new SearchPageController(
        document,
        new RuntimeClient(),
        () => new FakeWorker(),
      );
      controllers.push(controller);
      await controller.mount();
      return controller;
    }
    const search = await openTab();
    for (const id of optionIds) expect(element(id, HTMLInputElement).checked).toBe(true);
    element('exclude-quotes', HTMLInputElement).click();
    search.dispose();
    await openTab();
    expect(element('exclude-quotes', HTMLInputElement).checked).toBe(false);
    expect(element('exclude-signatures', HTMLInputElement).checked).toBe(true);
    expect(api.requests.filter((r) => r.type === 'settings.update')).toHaveLength(3);
  });

  it('only sends romaji when enabled and never expands a literal search', async () => {
    const { worker } = await mountSearch();
    const box = element('use-romaji', HTMLInputElement);
    const mode = element('search-mode', HTMLSelectElement);
    expect(box.checked).toBe(false);
    expect(worker.starts().at(-1)?.payload).not.toHaveProperty('romaji');
    box.click();
    expect(window.sessionStorage.getItem('thunder-ja-search.romaji')).toBe('true');
    expect(worker.starts().at(-1)?.payload).toMatchObject({ romaji: true });
    mode.value = 'literal';
    mode.dispatchEvent(new Event('change'));
    expect(box.disabled).toBe(true);
    expect(worker.starts().at(-1)?.payload).not.toHaveProperty('romaji');
    mode.value = 'kana';
    mode.dispatchEvent(new Event('change'));
    expect(box.disabled).toBe(false);
    expect(worker.starts().at(-1)?.payload).toMatchObject({ romaji: true });
  });

  it('clears sidebar filters without changing the search text or matching mode', async () => {
    const { worker } = await mountSearch();
    element('query', HTMLInputElement).value = '人工の検索語';
    element('search-mode', HTMLSelectElement).value = 'literal';
    element('filter-folder', HTMLSelectElement).value = 'test-folder';
    element('filter-read', HTMLSelectElement).value = 'false';
    element('filter-flagged', HTMLSelectElement).value = 'true';
    element('filter-attachment', HTMLSelectElement).value = 'false';
    element('filter-folder', HTMLSelectElement).dispatchEvent(
      new Event('change', { bubbles: true }),
    );
    const filteredRequest = worker.currentRequestId();
    worker.respond(filteredRequest, page());
    element('clear-filters', HTMLButtonElement).click();
    expect(worker.starts().at(-1)?.payload).toMatchObject({
      text: '人工の検索語',
      mode: 'literal',
      filters: { folderKeys: [], isRead: null, isFlagged: null, hasAttachments: null },
    });
    expect(worker.currentRequestId()).not.toBe(filteredRequest);
    expect(element('filter-folder', HTMLSelectElement).value).toBe('');
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('artificial-1');
    worker.respond(filteredRequest, page('old-filter-result'));
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('artificial-1');
  });

  it('shows separate sender, date, folder and snippet fields as safe text, including missing metadata', async () => {
    const { worker } = await mountSearch();
    const unsafeText = '<img src="https://invalid.example/x">';
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [
        {
          ...page().hits[0],
          docId: 'safe-text',
          fromText: unsafeText,
          toText: unsafeText,
          toHighlights: [{ startUtf16: 1, endUtf16: 4 }],
          folderName: unsafeText,
          snippet: unsafeText,
          sentAtMs: 1791475200000,
        },
        { ...page().hits[0], docId: 'missing-metadata', subject: '', fromText: '' },
      ],
    });
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.result-sender')?.textContent).toBe(unsafeText);
    expect(document.querySelector('.result-to mark')?.textContent).toBe('img');
    expect(document.querySelector('.result-folder')?.getAttribute('title')).toBe(unsafeText);
    expect(document.querySelector('.result-snippet')?.textContent).toBe(unsafeText);
    expect(document.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-10-08T16:00:00.000Z',
    );
    const rows = document.querySelectorAll('.result-open');
    expect(rows[1]?.querySelector('.result-subject')?.textContent).toBe('（件名なし）');
    expect(rows[1]?.querySelector('.result-sender')?.textContent).toBe('（差出人なし）');
    expect(rows[1]?.querySelector('.result-date')?.textContent).toBe('送信日不明');
  });

  it('limits an account search to its selected folders even with identical account labels', async () => {
    const { worker, api } = await mountSearch();
    const base = { accountName: 'Work', name: 'Inbox', isSelected: true };
    api.setFolders([
      { ...base, accountId: 'a', folderKey: 'one' },
      { ...base, accountId: 'a', folderKey: 'two' },
      { ...base, accountId: 'a', folderKey: 'outside', isSelected: false },
      { ...base, accountId: 'b', folderKey: 'three' },
    ]);
    await vi.advanceTimersByTimeAsync(10000);
    const folders = element('filter-folder', HTMLSelectElement);
    const account = Array.from(folders.options).find((o) => o.dataset.accountScope === 'a');
    expect(account).toBeDefined();
    folders.value = account?.value ?? '';
    folders.dispatchEvent(new Event('change'));
    expect(worker.starts().at(-1)).toMatchObject({
      payload: { filters: { folderKeys: ['one', 'two'] } },
    });
  });

  it('moves focus to the first result and back without opening mail', async () => {
    const { worker, api } = await mountSearch();
    worker.respond(worker.currentRequestId(), page());
    const q = element('query', HTMLInputElement);
    q.focus();
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    const row = document.querySelector<HTMLButtonElement>('.result-open');
    expect(document.activeElement).toBe(row);
    row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(q);
    expect(api.requests.some((r) => r.type === 'message.open')).toBe(false);
  });

  it('labels unread, flagged and attached mail in either view and omits unknown attachment status', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [
        { ...page('marked').hits[0], isRead: false, isFlagged: true, hasAttachments: true },
        { ...page('plain').hits[0], isRead: true, isFlagged: false, hasAttachments: null },
      ],
    });
    for (const mode of ['excerpt', 'list']) {
      document
        .querySelector<HTMLInputElement>('input[name=result-view][value=' + mode + ']')
        ?.click();
      const [marked, plain] = document.querySelectorAll('.result-open');
      expect(
        Array.from(marked?.querySelectorAll('.result-state') ?? [], (el) => el.textContent),
      ).toEqual(['●', '★', '添付']);
      expect(marked?.getAttribute('aria-label')).toContain('未読、スター付き、添付あり');
      expect(plain?.querySelector('.result-state')).toBeNull();
    }
    window.localStorage.removeItem('thunder-ja-search.result-view');
  });

  it('refreshes the active search once after scope invalidation and ignores an older status reply', async () => {
    let invalidate: (() => void) | undefined;
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        onmessage?: () => void;
        constructor(name: string) {
          if (name.endsWith('index-invalidation')) invalidate = () => this.onmessage?.();
        }
        close() {}
      },
    );
    const { worker, api, controller } = await mountSearch();
    const folder = element('filter-folder', HTMLSelectElement);
    folder.value = 'test-folder';
    folder.dispatchEvent(new Event('change'));
    const oldSearch = worker.currentRequestId();
    worker.respond(oldSearch, { ...page(), total: 51 });
    expect(element('pagination', HTMLElement).hidden).toBe(false);
    const send = vi.mocked(messenger.runtime.sendMessage);
    const original = send.getMockImplementation();
    if (!original || !invalidate) throw Error('missing_test_fixture');
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    send.mockImplementationOnce(async (message) => {
      const old = await original(message);
      await wait;
      return old;
    });
    await vi.advanceTimersByTimeAsync(10000);
    api.setFolders(
      ['test-folder', 'additional'].map((folderKey) => ({
        folderKey,
        accountName: '仕事',
        name: folderKey,
        isSelected: true,
      })),
    );
    invalidate();
    await vi.advanceTimersByTimeAsync(0);
    expect(element('pagination', HTMLElement).hidden).toBe(true);
    expect(worker.currentRequestId()).not.toBe(oldSearch);
    worker.respond(worker.currentRequestId(), page('fresh'));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(Array.from(folder.options).some((o) => o.value === 'additional')).toBe(true);
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('fresh');
    invalidate();
    await vi.advanceTimersByTimeAsync(0);
    const calls = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10000);
    expect(send.mock.calls.length).toBe(calls + 1);
    controller.dispose();
    await vi.advanceTimersByTimeAsync(20000);
    expect(send.mock.calls.length).toBe(calls + 1);
  });

  it('discards displayed matches when the worker invalidates their scope or contacts', async () => {
    const { worker } = await mountSearch();
    const requestId = worker.currentRequestId();
    worker.respond(requestId, page());
    expect(document.querySelector('.result-open')).not.toBeNull();
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: { version: 1, requestId, type: 'search.stale', payload: {} },
      }),
    );
    expect(document.querySelector('.result-open')).toBeNull();
    expect(worker.starts()).toHaveLength(2);
  });

  it('highlights source text without parsing email markup', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [
        {
          ...page().hits[0],
          subject: '<img> 髙崎',
          snippet: 'ｶﾞの資料',
          subjectHighlights: [{ startUtf16: 6, endUtf16: 8 }],
          snippetHighlights: [{ startUtf16: 0, endUtf16: 2 }],
        },
      ],
    });
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.result-subject mark')?.textContent).toBe('髙崎');
    expect(document.querySelector('.result-snippet mark')?.textContent).toBe('ｶﾞ');
    expect(document.querySelector('.result-subject')?.textContent).toBe('<img> 髙崎');
  });

  it('rejects invalid highlight ranges before rendering a result page', () => {
    for (const ranges of [
      [{ startUtf16: -1, endUtf16: 1 }],
      [{ startUtf16: 0, endUtf16: 9999 }],
      [{ startUtf16: 0, endUtf16: 0 }],
      [
        { startUtf16: 0, endUtf16: 2 },
        { startUtf16: 1, endUtf16: 3 },
      ],
    ]) {
      expect(() =>
        decodeSearchPage({
          ...page(),
          hits: page().hits.map((hit) => ({ ...hit, snippetHighlights: ranges })),
        }),
      ).toThrow('invalid_response');
    }
  });

  it('keeps completed single-page searches quiet, even during a posting rebuild', async () => {
    const { worker } = await mountSearch();
    for (const total of [1, 4, 50]) {
      worker.respond(worker.currentRequestId(), {
        ...page(),
        total,
        status: { ...status, phase: 'indexing', isRebuilding: true },
      });
      expect(element('result-count', HTMLElement).textContent).toBe(total + '件');
      expect(element('search-coverage', HTMLElement).textContent).toBe('');
    }
    expect(document.getElementById('index-status')).toBeNull();
    expect(element('contacts-option', HTMLLabelElement).hidden).toBe(true);
  });

  it('shows the contact control only when enabled and preserves a per-search opt-out on polling', async () => {
    const { api, worker } = await mountSearch();
    const wrapper = element('contacts-option', HTMLLabelElement);
    const box = element('use-contacts', HTMLInputElement);
    expect(wrapper.hidden).toBe(true);
    api.setContactsEnabled(true);
    await vi.advanceTimersByTimeAsync(10000);
    expect(wrapper.hidden).toBe(false);
    expect(worker.starts().at(-1)?.payload).toMatchObject({ useContacts: true });
    box.click();
    await vi.advanceTimersByTimeAsync(10000);
    expect(box.checked).toBe(false);
    api.setContactsEnabled(false);
    await vi.advanceTimersByTimeAsync(10000);
    expect(wrapper.hidden).toBe(true);
    expect(worker.starts().at(-1)?.payload).toMatchObject({ useContacts: false });
  });

  it('ignores an immediate cancellation acknowledgement during typing', async () => {
    const { worker } = await mountSearch();
    const original = worker.postMessage.bind(worker);
    worker.postMessage = (message: unknown) => {
      original(message);
      if (isObject(message) && message.type === 'search.cancel') {
        worker.dispatchEvent(
          new MessageEvent('message', {
            data: {
              version: 1,
              type: 'search.cancelled',
              requestId: message.requestId,
              payload: {},
            },
          }),
        );
      }
    };
    const query = element('query', HTMLInputElement);
    query.value = '変更';
    query.dispatchEvent(new Event('input'));
    expect(element('notice', HTMLElement).textContent).not.toContain('中止');
  });

  it('warns about incomplete initial folder enumeration', async () => {
    const { worker } = await mountSearch();
    worker.respond(
      worker.currentRequestId(),
      page('syncing', null, {
        ...status,
        phase: 'fetching',
        isRunning: true,
      }),
    );
    expect(element('search-coverage', HTMLElement).textContent).toContain(
      localized('coverageInitialScan'),
    );
  });

  it('navigates excerpt rows with the keyboard and suppresses activation during IME composition', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [page('one').hits[0], page('two').hits[0]],
    });
    const buttons = document.querySelectorAll<HTMLButtonElement>('.result-open');
    const first = buttons[0];
    const second = buttons[1];
    if (!first || !second) throw new Error('missing_test_results');
    first.focus();
    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(second);
    second.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).toBe(first);
    expect(
      first.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
  });

  it('does not search during composition or submit on the conversion Enter, then promotes the prefetch on explicit submission', async () => {
    const { worker } = await mountSearch();
    const query = element('query', HTMLInputElement);
    const firstRequestId = worker.currentRequestId();
    expect(
      query.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
    query.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    query.value = '人工変換';
    query.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    expect(query.dispatchEvent(enter)).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.starts()).toHaveLength(1);
    query.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    expect(
      query.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      ),
    ).toBe(false);
    element('search-form', HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(worker.starts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(299);
    expect(worker.starts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.starts()).toHaveLength(2);
    expect(worker.starts().at(-1)?.payload).toMatchObject({ text: '人工変換' });
    worker.respond(firstRequestId, page('stale-artificial'));
    expect(document.querySelectorAll('.result-open')).toHaveLength(0);
    element('search-button', HTMLButtonElement).click();
    expect(worker.starts()).toHaveLength(2);
    worker.respond(worker.currentRequestId(), page());
    expect(document.querySelectorAll('.result-open')).toHaveLength(1);
  });

  it('renders email fields as text, requests the next cursor, and ignores replies after cancellation', async () => {
    const { worker } = await mountSearch();
    const requestId = worker.currentRequestId();
    worker.respond(requestId, { ...page('artificial-1', 'opaque-next'), total: 51 });
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.result-subject')?.textContent).toContain('<img');
    document.querySelector<HTMLButtonElement>('#pagination button[data-page="1"]')?.click();
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'search.goto',
      requestId,
      payload: { cursor: 'opaque-next', pageIndex: 1 },
    });
    worker.respond(requestId, { ...page('artificial-2'), total: 51, pageIndex: 1 });
    expect(document.querySelectorAll('.result-open')).toHaveLength(1);
    expect(element('result-count', HTMLElement).textContent).toBe('51〜51 / 51件');
    const query = element('query', HTMLInputElement);
    query.value = '新しい人工検索';
    element('search-button', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(450);
    const cancelledId = worker.currentRequestId();
    element('cancel-search', HTMLButtonElement).click();
    worker.respond(cancelledId, page('late-artificial'));
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('artificial-2');
    expect(element('notice', HTMLElement).textContent).toBe('');
    expect(element('result-count', HTMLElement).textContent).toBe(
      localized('previousResultCount', '1'),
    );
  });

  it('suppresses duplicate message-open clicks while the first request is pending', async () => {
    const { worker, api } = await mountSearch();
    worker.respond(worker.currentRequestId(), page());
    const result = document.querySelector<HTMLButtonElement>('.result-open');
    if (result === null) throw new Error('missing_test_result');
    result.click();
    const open = element('preview-open', HTMLButtonElement);
    open.click();
    open.click();
    expect(api.requests.filter((request) => request.type === 'message.open')).toHaveLength(1);
  });

  it('limits indexing failure alerts to unfinished mail and dismisses repeated failures for the tab', async () => {
    const { api, controller, worker } = await mountSearch(true, {
      ...status,
      lastErrorCode: 'index_update_failed',
      recheckFailedCount: 2,
      contentLevel: 'files',
    });
    const popup = element('index-failure-popup', HTMLElement);
    expect(popup.hidden).toBe(true);
    worker.respond(worker.currentRequestId(), {
      ...page(),
      status: {
        ...status,
        recheckFailedCount: 2,
        contentLevel: 'files',
        fileCoverage: { pending: 4, partial: 2, checked: 6 },
      },
    });
    expect(element('search-coverage', HTMLElement).textContent).toBe('');
    const failed = { ...status, lastErrorCode: 'index_update_failed', failedCount: 2 };
    api.setIndexStatus(failed);
    await vi.advanceTimersByTimeAsync(10000);
    expect(popup.hidden).toBe(false);
    expect(popup.textContent).toContain('2通');
    element('dismiss-index-failure', HTMLButtonElement).click();
    expect(popup.hidden).toBe(true);
    controller.dispose();
    const restored = await mountSearch(false, failed);
    const current = element('index-failure-popup', HTMLElement);
    expect(current.hidden).toBe(true);
    restored.api.setIndexStatus({ ...failed, failedCount: 1 });
    await vi.advanceTimersByTimeAsync(10000);
    expect(current.hidden).toBe(true);
    restored.api.setIndexStatus({ ...failed, failedCount: 3 });
    await vi.advanceTimersByTimeAsync(10000);
    expect(current.hidden).toBe(false);
    element('dismiss-index-failure', HTMLButtonElement).click();
    restored.api.setIndexStatus({
      ...failed,
      failedCount: 0,
      pendingCount: 1,
      lastErrorCode: 'quota_exceeded',
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(current.hidden).toBe(false);
    restored.api.setIndexStatus(status);
    await vi.advanceTimersByTimeAsync(10000);
    expect(current.hidden).toBe(true);
  });

  it('shows the pending automatic retry while idle and removes the warning on a successful poll', async () => {
    const { api } = await mountSearch(false, {
      ...status,
      nextRetryAtMs: 60000,
      lastErrorCode: 'index_update_failed',
    });
    expect(element('sync-notice', HTMLElement).textContent).toContain('自動で再試行します。');
    expect(element('sync-settings', HTMLAnchorElement).hidden).toBe(true);
    api.setIndexStatus(status);
    await vi.advanceTimersByTimeAsync(10000);
    expect(element('sync-coverage', HTMLElement).hidden).toBe(true);
  });

  it('shows zero matches and links to recovery when enumeration has failed', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [],
      total: 0,
      status: { ...status, lastErrorCode: 'folder_scan_failed' },
    });
    expect(element('sync-notice', HTMLElement).textContent).toContain('メールの更新に失敗');
    expect(element('sync-settings', HTMLAnchorElement).hash).toBe('#index-settings');
    expect(element('notice', HTMLElement).textContent).toBe('一致するメールはありません。');
  });

  it('preserves the selected account when a newly selected folder has its former option value', async () => {
    const { worker, api } = await mountSearch();
    const folder = {
      folderKey: 'inbox',
      accountId: 'work',
      accountName: '仕事',
      name: '受信',
      isSelected: true,
    };
    api.setFolders([folder]);
    await vi.advanceTimersByTimeAsync(10000);
    const select = element('filter-folder', HTMLSelectElement);
    select.value = 'account:work';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    api.setFolders([folder, { ...folder, folderKey: 'account:work', name: 'その他' }]);
    await vi.advanceTimersByTimeAsync(10000);
    expect(select.selectedOptions[0]?.dataset.accountScope).toBe('work');
    expect(worker.starts().at(-1)?.payload).toMatchObject({
      filters: { folderKeys: ['inbox', 'account:work'] },
    });
  });

  it('refreshes folder choices after a rename and replaces an invalid filter with the current scope', async () => {
    const { worker, api } = await mountSearch();
    const select = element('filter-folder', HTMLSelectElement);
    select.value = 'test-folder';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(worker.starts().at(-1)?.payload).toMatchObject({
      filters: { folderKeys: ['test-folder'] },
    });
    api.setFolders([
      {
        folderKey: 'renamed-folder',
        accountName: '人工アカウント',
        name: '改名後の人工フォルダー',
        isSelected: true,
      },
    ]);
    await vi.advanceTimersByTimeAsync(10000);
    expect(Array.from(select.options).some((option) => option.value === 'test-folder')).toBe(false);
    expect(Array.from(select.options).some((option) => option.value === 'renamed-folder')).toBe(
      true,
    );
    expect(select.value).toBe('');
    expect(worker.starts().at(-1)?.payload).toMatchObject({ filters: { folderKeys: [] } });
  });

  it('rejects a page exceeding the requested default of 50 rows and disposes input listeners and its worker', async () => {
    const { worker, controller } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: Array.from({ length: 51 }, () => page().hits[0]),
    });
    expect(document.querySelectorAll('.result-open')).toHaveLength(0);
    expect(element('notice', HTMLElement).textContent).toContain('応答を受け取れませんでした');
    controller.dispose();
    expect(worker.isTerminated).toBe(true);
    const messageCount = worker.messages.length;
    element('query', HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.messages).toHaveLength(messageCount);
  });
});

it('opens idle with visible search categories, builds and removes a field condition', async () => {
  const { worker } = await mountSearch(false);
  expect(worker.starts()).toHaveLength(0);
  expect(element('notice', HTMLElement).textContent).toBe('');
  const category = document.querySelector<HTMLInputElement>(
    '.search-query-bar > #search-places input',
  );
  expect(category).toBeTruthy();
  category?.click();
  expect(document.querySelector('#query-pills .query-pill')).toBeNull();
  expect(document.querySelector('.query-row a')?.getAttribute('href')).toBe('options.html');
  expect(document.querySelector('#condition-builder #open-query-guide')).toBeTruthy();
  editCondition('subject', '予定 表');
  element('build-add', HTMLButtonElement).click();
  expect(worker.starts().at(-1)?.payload).toMatchObject({ text: '件名："予定 表"' });
  document.querySelector<HTMLButtonElement>('#query-pills .pill-remove')?.click();
  expect(worker.starts()).toHaveLength(1);
  expect(element('query', HTMLInputElement).value).toBe('');
});

it('switches between excerpt and list without restarting a search, and keeps the selected view', async () => {
  const { worker } = await mountSearch();
  const id = worker.currentRequestId();
  const hit = {
    ...page().hits[0],
    toText: '受信者',
    matchDetails: ['添付名：予定表.pdf'],
    matchDetailHighlights: [[{ startUtf16: 4, endUtf16: 7 }]],
  };
  worker.respond(id, { ...page(), hits: [hit], total: 1 });
  const row = document.querySelector('.result-open');
  expect(row?.querySelector('.result-match mark')?.textContent).toBe('予定表');
  expect(row?.querySelector('.result-to')?.textContent).toContain('受信者');
  const radio = document.querySelector<HTMLInputElement>('input[name=result-view][value=list]');
  if (!radio) throw new Error('missing_view_control');
  radio.click();
  expect(element('result-pane', HTMLElement).dataset.view).toBe('list');
  expect(document.querySelector('.result-open')).toBe(row);
  expect(worker.currentRequestId()).toBe(id);
  expect(element('result-count', HTMLElement).textContent).toBe('1件');
  await mountSearch(false);
  expect(element('result-pane', HTMLElement).dataset.view).toBe('list');
  window.localStorage.removeItem('thunder-ja-search.result-view');
});

it('hydrates the same page when switching a list search to excerpts', async () => {
  window.localStorage.setItem('thunder-ja-search.result-view', 'list');
  try {
    const { worker } = await mountSearch();
    const id = worker.currentRequestId();
    expect(worker.starts()[0]).toMatchObject({ payload: { includeSnippets: false } });
    const current = page('current-mail');
    worker.respond(id, {
      ...current,
      total: 101,
      pageIndex: 1,
      hits: [{ ...current.hits[0], snippet: '' }],
    });
    expect(document.querySelector('.result-snippet')).toBeNull();
    document.querySelector<HTMLInputElement>('input[name=result-view][value=excerpt]')?.click();
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'search.goto',
      requestId: id,
      payload: { pageIndex: 1, includeSnippets: true },
    });
    worker.respond(id, { ...current, total: 101, pageIndex: 1 });
    expect(document.querySelector('.result-snippet')?.textContent).toBe('人工的な本文抜粋');
    expect(worker.starts()).toHaveLength(1);
  } finally {
    window.localStorage.removeItem('thunder-ja-search.result-view');
  }
});

it('shows provisional and final counts separately without duplicating the preview rows', async () => {
  const { worker } = await mountSearch();
  const id = worker.currentRequestId();
  await vi.advanceTimersByTimeAsync(200);
  worker.dispatchEvent(
    new MessageEvent('message', {
      data: {
        version: 1,
        type: 'search.preview',
        requestId: id,
        payload: { hits: page().hits, foundCount: 1 },
      },
    }),
  );
  expect(element('result-count', HTMLElement).textContent).toContain('検索中…（1件）');
  worker.respond(id, { ...page(), total: 1, hits: page().hits });
  expect(element('result-count', HTMLElement).textContent).toBe('1件');
  expect(document.querySelectorAll('.result-open')).toHaveLength(1);
});

it('shows the localized heading for legacy and exclusion-only queries and pinpoints syntax errors', async () => {
  const { worker } = await mountSearch(false);
  const query = element('query', HTMLInputElement);
  const submit = element('search-button', HTMLButtonElement);
  const clearPills = () => {
    const selector = '#query-pills .pill-remove';
    const count = document.querySelectorAll(selector).length;
    // Removing a pill redraws the group. Click a currently attached button each time.
    for (let i = 0; i < count; i++) document.querySelector<HTMLButtonElement>(selector)?.click();
  };
  for (const [input, label] of [
    ['attachment:予定表 until:2026-03-31', '添付名：予定表 終了日：2026-03-31'],
    ['exclude:広告', '除外：広告'],
    ['subject-state:無題', '件名状態：無題'],
  ] as const) {
    clearPills();
    query.value = input;
    submit.click();
    expect(element('result-heading', HTMLElement).textContent).toContain(label);
  }
  let count = worker.starts().length;
  for (const [input, part, advice] of [
    ['件名：会議 本文："資料', '"資料', '引用符'],
    ['本文：', '本文：', '値を入力'],
    ['終了日：2026-02-30', '終了日：2026-02-30', '実在する日付'],
  ] as const) {
    clearPills();
    count = worker.starts().length;
    query.value = input;
    submit.click();
    expect(query.getAttribute('aria-invalid')).toBe('true');
    expect(element('notice', HTMLElement).textContent).toContain(part);
    expect(element('notice', HTMLElement).textContent).toContain(advice);
    expect(document.querySelector('#query-pills .query-pill')).toBeNull();
    expect(worker.starts()).toHaveLength(count);
  }
  query.value = '本文：資料';
  submit.click();
  expect(query.hasAttribute('aria-invalid')).toBe(false);
  expect(worker.starts()).toHaveLength(count + 1);
});

it('marks excluded fields before a search, links the settings and retries zero results with kana matching', async () => {
  const indexStatus: IndexStatus = { ...status, contentLevel: 'headers' };
  const { worker } = await mountSearch(false, indexStatus);
  for (const value of ['body', 'attachment', 'file']) {
    const control = document.querySelector<HTMLInputElement>(
      '#search-places input[value="' + value + '"]',
    );
    expect(control?.disabled).toBe(true);
    expect(control?.closest('label')?.title).toBe('設定で対象外');
  }
  expect(document.getElementById('contacts-settings-link')).toBeNull();
  const query = element('query', HTMLInputElement);
  const submit = element('search-button', HTMLButtonElement);
  const retry = element('retry-kana', HTMLButtonElement);
  for (const text of ['本文：会議', 'PDF', '資料 除外：かな', '除外：ｶﾅ']) {
    query.value = text;
    submit.click();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [],
      total: 0,
      status: indexStatus,
    });
    expect(retry.hidden).toBe(true);
  }
  for (const remove of document.querySelectorAll<HTMLButtonElement>('#query-pills .pill-remove'))
    remove.click();
  query.value = '本文：かいぎ';
  submit.click();
  worker.respond(worker.currentRequestId(), { ...page(), hits: [], total: 0, status: indexStatus });
  expect(element('notice', HTMLElement).textContent).toBe('一致するメールはありません。');
  const link = element('coverage-settings', HTMLAnchorElement);
  expect(link.hidden).toBe(false);
  expect(link.hash).toBe('#content-level');
  expect(retry.hidden).toBe(false);
  retry.click();
  expect(worker.starts().at(-1)?.payload).toMatchObject({ text: '本文：かいぎ', mode: 'kana' });
  worker.respond(worker.currentRequestId(), { ...page(), hits: [], total: 0, status: indexStatus });
  expect(retry.hidden).toBe(true);
});

it('quotes only when needed and preserves punctuation when the builder creates a query', async () => {
  const { worker } = await mountSearch(false);
  const query = element('query', HTMLInputElement);
  const add = element('build-add', HTMLButtonElement);
  for (const text of ['第1回 会議', '山田　太郎', 'C:\\資料', '議事"案"']) {
    document.querySelector<HTMLButtonElement>('#query-pills .pill-remove')?.click();
    query.value = '';
    editCondition('subject', text);
    add.click();
    expect(document.querySelector('.query-pill button')?.textContent).toMatch(/^件名：".+"$/u);
    expect(worker.starts().at(-1)?.payload).toMatchObject({
      structuredQuery: { tokens: [{ field: 'subject', value: text }] },
    });
  }
  for (const [key, input, expected] of [
    ['period', '先月', '期間：先月'],
    ['until', '2026-03-31', '終了日：2026-03-31'],
    ['exclude', '通知', '除外：通知'],
  ] as const) {
    document.querySelector<HTMLButtonElement>('#query-pills .pill-remove')?.click();
    query.value = '';
    editCondition(key, input);
    add.click();
    expect(document.querySelector('.query-pill button')?.textContent).toBe(expected);
  }
});

it('hides a related action when an equivalent condition is active or data is missing', async () => {
  const { worker } = await mountSearch(false);
  const query = element('query', HTMLInputElement);
  query.value = '差出人：Sender@example.test';
  element('search-button', HTMLButtonElement).click();
  worker.respond(worker.currentRequestId(), {
    ...page(),
    hits: [{ ...page().hits[0], subject: '', senderAddresses: ['sender@example.test'] }],
  });
  const panel = document.querySelector<HTMLElement>('.related-panel');
  if (!panel) throw new Error('missing_related_panel');
  panel.matches = () => false;
  panel.showPopover = vi.fn();
  document.querySelector<HTMLButtonElement>('.related-trigger')?.click();
  expect([...panel.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
    'この差出人を除外する',
    'この差出人との送受信を見る',
    'この相手の読み・別名を辞書登録する',
  ]);
  element('search-button', HTMLButtonElement).click();
  worker.respond(worker.currentRequestId(), {
    ...page(),
    hits: [{ ...page().hits[0], subject: '' }],
  });
  expect(document.querySelector('.related-trigger')).toBeNull();
});

it('labels the related-person action as a new search, resets the folder and can restore the query', async () => {
  const { worker } = await mountSearch(false);
  const query = element('query', HTMLInputElement);
  query.value = '最初';
  element('filter-folder', HTMLSelectElement).value = 'test-folder';
  element('filter-flagged', HTMLSelectElement).value = 'true';
  element('exclude-signatures', HTMLInputElement).click();
  element('search-button', HTMLButtonElement).click();
  worker.respond(worker.currentRequestId(), {
    ...page(),
    total: 1,
    hits: [
      { ...page().hits[0], senderAddresses: ['sender@example.invalid'], folderKey: 'test-folder' },
    ],
  });
  const panel = document.querySelector<HTMLElement>('.related-panel');
  if (!panel) throw new Error('missing_related_panel');
  // happy-dom does not implement the native popover API.
  panel.matches = () => false;
  panel.showPopover = vi.fn();
  panel.hidePopover = vi.fn();
  document.querySelector<HTMLButtonElement>('.related-trigger')?.click();
  const action = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.result-actions button'),
  ).find((button) => button.textContent.includes('この差出人との送受信を見る'));
  expect([...panel.querySelectorAll('button')].map((b) => b.textContent)).toEqual([
    'この差出人で絞る',
    'この差出人を除外する',
    'この差出人との送受信を見る',
    '同じ件名で探す',
    'この相手の読み・別名を辞書登録する',
  ]);
  expect(action).toBeDefined();
  action?.click();
  expect(worker.starts().at(-1)?.payload).toMatchObject({
    text: '相手：sender@example.invalid',
    filters: { isFlagged: null, folderKeys: [] },
  });
  element('exclude-quotes', HTMLInputElement).click();
  element('exclude-signatures', HTMLInputElement).click();
  element('restore-query', HTMLButtonElement).click();
  expect(element('exclude-quotes', HTMLInputElement).checked).toBe(false);
  expect(element('exclude-signatures', HTMLInputElement).checked).toBe(true);
  expect(window.sessionStorage.getItem('thunder-ja-search.exclude-quotes')).toBeNull();
  expect(window.sessionStorage.getItem('thunder-ja-search.exclude-signatures')).toBe('true');
  expect(worker.starts().at(-1)?.payload).toMatchObject({
    text: '最初',
    filters: { isFlagged: true, folderKeys: ['test-folder'], excludeSignatures: true },
  });
});

it('describes body coverage for the selected scope and omits absent retrieval problems', async () => {
  const { worker } = await mountSearch();
  const query = element('query', HTMLInputElement);
  const search = element('search-button', HTMLButtonElement);
  const summary = element('search-coverage', HTMLElement);
  query.value = '本文：資料';
  search.click();
  worker.respond(worker.currentRequestId(), {
    ...page(),
    status: {
      ...status,
      documentCount: 1234,
      readyCount: 1230,
      pendingCount: 3,
      failedCount: 1,
      isPaused: true,
    },
  });
  expect(summary.textContent).toBe('本文の読み込み待ち 3通 ・ 本文を検索できないメール 1通');
  search.click();
  worker.respond(worker.currentRequestId(), {
    ...page(),
    total: 0,
    hits: [],
    status: {
      ...status,
      documentCount: 0,
      readyCount: 0,
    },
  });
  expect(summary.textContent).toBe('');
});

describe('stable result updates', () => {
  function complete(worker: FakeWorker, docId = 'artificial-stable', revision = 1) {
    worker.respond(worker.currentRequestId(), {
      ...page(docId),
      total: 1,
      pageIndex: 0,
      cursor: 'artificial-cursor',
      snapshotRevision: revision,
      status: { ...status, revision },
    });
  }

  it('previews retained rows using their own conditions until the replacement arrives', async () => {
    const { worker } = await mountSearch(false, { ...status, isRunning: true });
    const query = element('query', HTMLInputElement);
    const submit = element('search-button', HTMLButtonElement);
    query.value = 'Alpha';
    submit.click();
    complete(worker, 'alpha');
    query.value = 'Bravo';
    submit.click();
    document.querySelector<HTMLButtonElement>('.result-open')?.click();
    expect(worker.messages.at(-1)?.payload).toMatchObject({ docId: 'alpha', query: 'Alpha' });
    complete(worker, 'bravo');
    expect(element('preview-open', HTMLButtonElement).disabled).toBe(true);
    document.querySelector<HTMLButtonElement>('.result-open')?.click();
    expect(worker.messages.at(-1)?.payload).toMatchObject({ docId: 'bravo', query: 'Bravo' });
  });

  it('removes the previous mail and preview on dictionary failure, then shows the new match reason on retry', async () => {
    const { worker } = await mountSearch(false);
    const query = element('query', HTMLInputElement);
    const submit = element('search-button', HTMLButtonElement);
    query.value = 'Alpha';
    submit.click();
    const alpha = worker.currentRequestId();
    worker.respond(alpha, {
      ...page(),
      total: 1,
      hits: [{ ...page().hits[0], docId: 'alpha', subject: 'PostgreSQL Alpha' }],
    });
    document.querySelector<HTMLButtonElement>('.result-open')?.click();
    expect(element('preview-title', HTMLElement).textContent).toBe('PostgreSQL Alpha');
    query.value = '読み：れいわ 読み：しはらい';
    submit.click();
    const failed = worker.currentRequestId();
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: {
          version: 1,
          requestId: failed,
          type: 'search.failed',
          payload: { code: 'reading_dictionary_unavailable' },
        },
      }),
    );
    worker.respond(alpha, page('obsolete'));
    worker.respond(failed, page('late'));
    expect(element('results', HTMLElement).childElementCount).toBe(0);
    expect(element('result-count', HTMLElement).textContent).toBe('');
    expect(element('preview-open', HTMLButtonElement).disabled).toBe(true);
    expect(element('preview-title', HTMLElement).textContent).not.toContain('Alpha');
    expect(element('notice', HTMLElement).textContent).toContain('読み辞書');
    submit.click();
    const reason = '推定読み（令和 支払い）：れいわ しはらい';
    worker.respond(worker.currentRequestId(), {
      ...page(),
      total: 1,
      hits: [{ ...page().hits[0], docId: 'bravo', subject: '令和 支払い', matchDetails: [reason] }],
    });
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('bravo');
    expect(document.querySelector('.result-match')?.textContent).toBe(reason);
    expect(element('result-count', HTMLElement).textContent).toBe('1件');
    expect(element('notice', HTMLElement).textContent).toBe('');
  });

  it.each(['refresh', 'queued page', 'partial results'])(
    'reports a failure during %s without keeping a successful count',
    async (phase) => {
      const running = { ...status, revision: 1, isRunning: true };
      const { worker } = await mountSearch(true, running);
      const send = (type: string, payload: unknown) =>
        worker.dispatchEvent(
          new MessageEvent('message', {
            data: { version: 1, requestId: worker.currentRequestId(), type, payload },
          }),
        );
      if (phase === 'partial results') {
        send('search.preview', { hits: page('partial').hits, foundCount: 1 });
      } else {
        worker.respond(worker.currentRequestId(), {
          ...page('old'),
          total: 51,
          snapshotRevision: 1,
        });
        running.revision++;
        await vi.advanceTimersByTimeAsync(2000);
        expect(worker.starts()).toHaveLength(2);
        if (phase === 'queued page')
          document.querySelector<HTMLButtonElement>('#pagination button[data-page="1"]')?.click();
      }
      expect(document.querySelector('.result-row')).not.toBeNull();
      send('search.failed', { code: 'search_failed' });
      expect(element('notice', HTMLElement).textContent).toContain('検索に失敗');
      expect(element('result-count', HTMLElement).textContent).toBe('');
      expect(element('pagination', HTMLElement).hidden).toBe(true);
      expect(element('results', HTMLElement).childElementCount).toBe(0);
      expect(element('results', HTMLElement).getAttribute('aria-busy')).toBe('false');
      await vi.advanceTimersByTimeAsync(6000);
      expect(element('notice', HTMLElement).textContent).toContain('検索に失敗');
    },
  );

  it('relabels retained rows and retires unavailable page controls when typing interrupts a page load', async () => {
    const { worker } = await mountSearch();
    const requestId = worker.currentRequestId();
    worker.respond(requestId, { ...page('alpha'), total: 51 });
    document.querySelector<HTMLButtonElement>('#pagination button[data-page="1"]')?.click();
    await vi.advanceTimersByTimeAsync(250);
    const query = element('query', HTMLInputElement);
    query.value = 'Bravo';
    query.dispatchEvent(new Event('input'));
    worker.respond(requestId, { ...page('late'), total: 51, pageIndex: 1 });
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('alpha');
    expect(element('result-count', HTMLElement).textContent).toBe(
      localized('previousResultCount', '1'),
    );
    expect(element('pagination', HTMLElement).hidden).toBe(true);
  });

  it('keeps searching the selected folder and flags after clearing the search words', async () => {
    const { worker } = await mountSearch(false);
    element('filter-folder', HTMLSelectElement).value = 'test-folder';
    element('filter-read', HTMLSelectElement).value = 'false';
    element('filter-flagged', HTMLSelectElement).value = 'true';
    element('query', HTMLInputElement).value = '件名：資料';
    element('search-button', HTMLButtonElement).click();
    const clear = element('clear-query', HTMLButtonElement);
    const old = worker.currentRequestId();
    clear.click();
    expect(worker.currentRequestId()).not.toBe(old);
    expect(worker.starts().at(-1)?.payload).toMatchObject({
      text: '',
      filters: { folderKeys: ['test-folder'], isRead: false, isFlagged: true },
    });
    expect(clear.hidden).toBe(true);
    worker.respond(worker.currentRequestId(), page('filtered'));
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('filtered');
  });

  it.each([
    ['期間：今日', 2],
    ['期間：今月', 1],
  ])('checks the resolved dates for %s before promoting a prefetch', async (text, starts) => {
    const { worker } = await mountSearch(false);
    vi.setSystemTime(new Date(2026, 11, 10, 23, 59, 50));
    const query = element('query', HTMLInputElement);
    query.value = text;
    query.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.starts()).toHaveLength(1);
    worker.respond(worker.currentRequestId(), page('prefetched'));
    vi.setSystemTime(new Date(2026, 11, 11, 0, 0, 1));
    element('search-button', HTMLButtonElement).click();
    expect(worker.starts()).toHaveLength(starts);
  });

  it('clears the draft and confirmed query, cancels a prefetch and restores focus', async () => {
    const { worker } = await mountSearch(false);
    const clear = element('clear-query', HTMLButtonElement);
    const query = element('query', HTMLInputElement);
    expect(clear.hidden).toBe(true);
    query.value = '件名：資料';
    element('search-button', HTMLButtonElement).click();
    expect(document.querySelector('#query-pills .query-pill')).not.toBeNull();
    query.value = 'draft';
    query.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(300);
    const pending = worker.currentRequestId();
    expect(clear.hidden).toBe(false);
    clear.click();
    worker.respond(pending, page());
    expect(query.value).toBe('');
    expect(clear.hidden).toBe(true);
    expect(document.querySelector('#query-pills .query-pill, .result-open')).toBeNull();
    expect(document.activeElement).toBe(query);
  });

  it('keeps rows and summaries while typing and replaces changed highlights on the first response', async () => {
    const { worker } = await mountSearch();
    complete(worker);
    const results = element('results', HTMLElement);
    const count = element('result-count', HTMLElement);
    const oldRow = results.firstElementChild;
    const oldCount = count.textContent;
    const coverage = element('search-coverage', HTMLElement).textContent;
    const query = element('query', HTMLInputElement);
    for (const word of ['人工資', '人工資料']) {
      query.value = word;
      query.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(100);
      expect(results.firstElementChild).toBe(oldRow);
      expect(element('search-coverage', HTMLElement).textContent).toBe(coverage);
      expect(count.textContent).toBe(oldCount);
      expect(worker.starts()).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(worker.starts()).toHaveLength(2);
    expect(results.dataset.updating).toBeUndefined();
    expect(results.firstElementChild).toBe(oldRow);
    expect(count.hasAttribute('data-loading')).toBe(false);
    complete(worker);
    expect(results.firstElementChild).toBe(oldRow);
    element('search-button', HTMLButtonElement).click();
    expect(worker.messages.at(-1)?.type).toBe('search.validate');
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: {
          version: 1,
          type: 'search.validated',
          requestId: worker.currentRequestId(),
          payload: true,
        },
      }),
    );
    expect(worker.starts()).toHaveLength(2);
    expect(results.firstElementChild).not.toBe(oldRow);
    expect(results.firstElementChild).not.toBeNull();
    expect(results.hasAttribute('data-updating')).toBe(false);
    expect(results.getAttribute('aria-busy')).toBe('false');
    await vi.advanceTimersByTimeAsync(151);
    expect(element('cancel-search', HTMLButtonElement).hidden).toBe(true);
    expect(count.hasAttribute('data-loading')).toBe(false);
  });

  it('ignores old completions and delayed indicators when typing interrupts an in-flight update', async () => {
    const { worker } = await mountSearch();
    complete(worker);
    const query = element('query', HTMLInputElement);
    query.value = '人工変更';
    element('search-button', HTMLButtonElement).click();
    const interrupted = worker.currentRequestId();
    const count = element('result-count', HTMLElement);
    const row = document.querySelector('.result-row');
    const enter = (text: string) => {
      query.value = text;
      query.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await vi.advanceTimersByTimeAsync(80);
    enter('人工変');
    await vi.advanceTimersByTimeAsync(90);
    enter('人工');
    worker.respond(interrupted, { ...page('obsolete-result'), cursor: 'old', pageIndex: 0 });
    await vi.advanceTimersByTimeAsync(299);
    expect(count.hasAttribute('data-loading')).toBe(false);
    expect(document.querySelector('.result-row')).toBe(row);
    expect(worker.starts()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(worker.starts()).toHaveLength(3);
    complete(worker);
    expect(count.hasAttribute('data-loading')).toBe(false);
    expect(element('cancel-search', HTMLButtonElement).hidden).toBe(true);
    expect(document.querySelector('[data-doc-id="obsolete-result"]')).toBeNull();
  });

  it('delays the loading controls, keeps preview rows interactive, and ignores late cancelled pages', async () => {
    const { worker } = await mountSearch();
    const count = element('result-count', HTMLElement);
    const cancel = element('cancel-search', HTMLButtonElement);
    const search = element('search-button', HTMLButtonElement);
    search.focus();
    await vi.advanceTimersByTimeAsync(199);
    expect(cancel.hidden).toBe(true);
    expect(count.hasAttribute('data-loading')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(count.hasAttribute('data-loading')).toBe(true);
    await vi.advanceTimersByTimeAsync(249);
    expect(cancel.hidden).toBe(true);
    expect(search.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel.hidden).toBe(false);
    expect(search.hidden).toBe(true);
    expect(document.activeElement).toBe(cancel);
    await vi.advanceTimersByTimeAsync(1500);
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: {
          version: 1,
          type: 'search.progress',
          requestId: worker.currentRequestId(),
          payload: { scannedCount: 900 },
        },
      }),
    );
    expect(count.textContent).toBe(localized('searchLoading'));
    expect(element('search-coverage', HTMLElement).textContent).toBe('');
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: {
          version: 1,
          type: 'search.preview',
          requestId: worker.currentRequestId(),
          payload: { hits: page().hits, foundCount: 1 },
        },
      }),
    );
    expect(document.querySelectorAll('.result-open')).toHaveLength(1);
    expect(count.textContent).toContain('検索中…（1件）');
    cancel.click();
    expect(cancel.hidden).toBe(true);
    expect(search.hidden).toBe(false);
    expect(document.activeElement).toBe(element('query', HTMLInputElement));
    expect(count.hasAttribute('data-loading')).toBe(false);
    const visible = document.querySelector('.result-row');
    complete(worker, 'artificial-late');
    expect(document.querySelector('.result-row')).toBe(visible);
  });

  it('keeps an older search snapshot without restarting on index polls even when new mail arrives', async () => {
    const running = { ...status, revision: 2, isRunning: true, lastCheckedAtMs: 111 };
    const { worker } = await mountSearch(true, running);
    worker.respond(worker.currentRequestId(), {
      ...page(),
      total: 1,
      cursor: 'artificial-running',
      pageIndex: 0,
      snapshotRevision: 1,
      status: running,
    });
    const row = document.querySelector('.result-row');
    await vi.advanceTimersByTimeAsync(4001);
    expect(worker.starts()).toHaveLength(1);
    expect(document.querySelector('.result-row')).toBe(row);
    running.revision = 3;
    await vi.advanceTimersByTimeAsync(2001);
    expect(worker.starts()).toHaveLength(1);
    running.isRunning = false;
    await vi.advanceTimersByTimeAsync(2001);
    expect(worker.starts()).toHaveLength(1);
    expect(document.querySelector('.result-row')).toBe(row);
  });

  it('silently refreshes first-sync results at most once per four seconds and retains the selected preview', async () => {
    const running = { ...status, revision: 1, isRunning: true };
    const { worker } = await mountSearch(true, running);
    complete(worker, 'kept');
    const row = document.querySelector<HTMLButtonElement>('.result-open');
    if (!row) throw new Error('missing_result_row');
    row.focus();
    row.click();
    const open = element('preview-open', HTMLButtonElement);
    expect(open.disabled).toBe(false);
    running.revision = 2;
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(2);
    const body = element('preview-body', HTMLElement);
    const previous = body.textContent;
    const requestId = worker.currentRequestId();
    worker.dispatchEvent(
      new MessageEvent('message', {
        data: {
          version: 1,
          requestId,
          type: 'search.preview',
          payload: { hits: [], foundCount: 0 },
        },
      }),
    );
    worker.respond(requestId, { ...page('kept'), snapshotRevision: 2, status: running });
    expect(document.activeElement).toBe(row);
    expect(row.getAttribute('aria-current')).toBe('true');
    expect(open.disabled).toBe(false);
    expect(body.textContent).toBe(previous);
    running.revision = 3;
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(3);
    worker.respond(worker.currentRequestId(), {
      ...page('newer'),
      hits: [...page('newer').hits, ...page('kept').hits],
      snapshotRevision: 3,
      status: running,
    });
    const moved = document.querySelector('[data-doc-id="kept"] .result-open');
    expect(moved).not.toBe(row);
    expect(document.activeElement).toBe(moved);
    expect(moved?.getAttribute('aria-current')).toBe('true');
    expect(body.textContent).toBe(previous);
    running.revision = 4;
    await vi.advanceTimersByTimeAsync(4000);
    complete(worker, 'newer', 4);
    expect(open.disabled).toBe(true);
  });

  it('recovers an expired cursor at the requested page and bounds repeated stale retries', async () => {
    const { worker } = await mountSearch();
    const current = () => worker.currentRequestId();
    const send = (type: string, payload: object = {}) =>
      worker.dispatchEvent(
        new MessageEvent('message', {
          data: { version: 1, type, requestId: current(), payload },
        }),
      );
    worker.respond(current(), { ...page(), total: 151, cursor: 'before' });
    document.querySelector<HTMLButtonElement>('button[data-page="3"]')?.click();
    send('search.failed', { code: 'cursor_expired' });
    expect(worker.starts()).toHaveLength(2);
    worker.respond(current(), { ...page(), total: 62, cursor: 'after' });
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'search.goto',
      payload: { pageIndex: 1, cursor: 'after' },
    });
    send('search.stale');
    send('search.stale');
    send('search.stale');
    expect(worker.starts()).toHaveLength(4);
    expect(element('notice', HTMLElement).textContent).toBe(localized('searchStale'));
  });

  it('honors a page click during silent refresh using the new cursor without replacing the visible rows first', async () => {
    const running = { ...status, revision: 1, isRunning: true };
    const { worker } = await mountSearch(true, running);
    const original = worker.currentRequestId();
    worker.respond(original, { ...page('visible'), total: 62, snapshotRevision: 1 });
    running.revision = 2;
    await vi.advanceTimersByTimeAsync(2000);
    const fresh = worker.currentRequestId();
    expect(fresh).not.toBe(original);
    document.querySelector<HTMLButtonElement>('#pagination [data-page="1"]')?.click();
    worker.respond(fresh, {
      ...page('replacement'),
      total: 62,
      snapshotRevision: 2,
      cursor: 'new-cursor',
    });
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('visible');
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'search.goto',
      requestId: fresh,
      payload: { pageIndex: 1, cursor: 'new-cursor' },
    });
    worker.respond(original, page('late'));
    worker.respond(fresh, { ...page('second'), total: 62, pageIndex: 1, snapshotRevision: 2 });
    expect(document.querySelector('.result-row')?.getAttribute('data-doc-id')).toBe('second');
  });

  it('keeps first-sync results still on later pages and while interacting with a row or condition', async () => {
    const running = { ...status, revision: 1, isRunning: true };
    const { worker } = await mountSearch(true, running);
    const respond = (pageIndex: number) =>
      worker.respond(worker.currentRequestId(), {
        ...page(),
        total: 101,
        pageIndex,
        snapshotRevision: 1,
        status: { ...running, revision: 1 },
      });
    respond(1);
    running.revision = 2;
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(1);
    respond(0);
    const trigger = document.querySelector<HTMLButtonElement>('.related-trigger');
    trigger?.setAttribute('aria-expanded', 'true');
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(1);
    trigger?.setAttribute('aria-expanded', 'false');
    const editor = document.createElement('input');
    element('query-pills', HTMLElement).append(editor);
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(1);
    editor.remove();
    const preview = element('document-preview', HTMLElement);
    preview.setAttribute('aria-modal', 'true');
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(1);
    preview.removeAttribute('aria-modal');
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker.starts()).toHaveLength(2);
  });

  it('marks only successful opens and keeps the visit when a fresh query renders the same message', async () => {
    const { worker } = await mountSearch();
    complete(worker);
    const open = document.querySelector<HTMLButtonElement>('.result-open');
    if (!open) throw new Error('missing_fixture_hit');
    const send = vi.mocked(messenger.runtime.sendMessage);
    send.mockResolvedValueOnce({ ok: true, value: { kind: 'missing' } });
    open.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.result-visited')).toBeNull();
    send.mockResolvedValueOnce({
      ok: true,
      value: {
        kind: 'ambiguous',
        candidates: [{ selectionToken: 'candidate', label: '人工候補' }],
      },
    });
    open.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.result-visited')).toBeNull();
    send.mockResolvedValueOnce({ ok: true, value: { kind: 'opened' } });
    document.querySelector<HTMLButtonElement>('#candidate-list button')?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector('.result-visited .result-open')).toBe(open);
    element('search-button', HTMLButtonElement).click();
    complete(worker);
    expect(document.querySelector('.result-visited')).not.toBeNull();
  });
});

describe('folder shortcut', () => {
  it('opens the folder shortcut ready for typing and sends the selected folder with the first query', async () => {
    window.history.replaceState(null, '', '#folder=test-folder');
    const { worker } = await mountSearch(false);
    const query = element('query', HTMLInputElement);
    expect(document.activeElement).toBe(query);
    expect(element('filter-folder', HTMLSelectElement).value).toBe('test-folder');
    expect(document.querySelector('#query-pills .query-pill button')?.textContent).toContain(
      '人工フォルダー',
    );
    expect(worker.starts()).toHaveLength(0);
    query.value = 'tanaka mitu';
    query.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.starts().at(-1)).toMatchObject({
      payload: { text: 'tanaka mitu', filters: { folderKeys: ['test-folder'] } },
    });
    expect(window.location.hash).toBe('');
  });

  it('keeps folder shortcut input typed while the search page initializes', async () => {
    window.history.replaceState(null, '', '#folder=test-folder');
    const pending = mountSearch(false);
    const query = element('query', HTMLInputElement);
    expect(document.activeElement).toBe(query);
    query.value = 'tanaka';
    query.dispatchEvent(new Event('input', { bubbles: true }));
    const { worker } = await pending;
    expect(worker.starts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.starts().at(-1)).toMatchObject({
      payload: { text: 'tanaka', filters: { folderKeys: ['test-folder'] } },
    });
  });

  it('waits for IME confirmation when composing during folder shortcut startup', async () => {
    window.history.replaceState(null, '', '#folder=test-folder');
    const pending = mountSearch(false);
    const query = element('query', HTMLInputElement);
    query.dispatchEvent(new Event('compositionstart'));
    query.value = 'みつも';
    const { worker } = await pending;
    expect(worker.starts()).toHaveLength(0);
    query.value = '見積';
    query.dispatchEvent(new Event('compositionend'));
    await vi.advanceTimersByTimeAsync(300);
    expect(worker.starts().at(-1)).toMatchObject({
      payload: { text: '見積', filters: { folderKeys: ['test-folder'] } },
    });
  });

  it('explains the folder shortcut fallback and searches all configured folders', async () => {
    window.history.replaceState(null, '', '#folder=unconfigured%26special');
    const { worker } = await mountSearch(false);
    expect(element('filter-folder', HTMLSelectElement).value).toBe('');
    const hint = element('folder-launch-notice', HTMLElement);
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('検索対象外');
    element('query', HTMLInputElement).value = '見積';
    element('search-button', HTMLButtonElement).click();
    expect(worker.starts().at(-1)).toMatchObject({ payload: { filters: { folderKeys: [] } } });
    expect(window.location.hash).toBe('');
  });
});

it('widens a zero-result search to all folders and restores the previous scope', async () => {
  const { worker } = await mountSearch(false);
  const folder = element('filter-folder', HTMLSelectElement);
  folder.value = 'test-folder';
  element('query', HTMLInputElement).value = '会議';
  element('filter-flagged', HTMLSelectElement).value = 'true';
  element('search-button', HTMLButtonElement).click();
  worker.respond(worker.currentRequestId(), { ...page(), hits: [], total: 0 });
  const widen = element('widen-scope', HTMLButtonElement);
  expect(widen.hidden).toBe(false);
  widen.click();
  expect(worker.starts().at(-1)?.payload).toMatchObject({
    text: '会議',
    filters: { folderKeys: [], isFlagged: true },
  });
  element('restore-query', HTMLButtonElement).click();
  expect(folder.value).toBe('test-folder');
});

it('expands matching members inside a topic, reports both counts and returns to individual mail', async () => {
  const { worker } = await mountSearch();
  const group = element('group-threads', HTMLInputElement);
  expect(group.checked).toBe(true);
  const parent = page('newest').hits[0],
    child = { ...page('older').hits[0], threadDepth: 9 };
  worker.respond(worker.currentRequestId(), {
    ...page(),
    total: 1,
    mailTotal: 2,
    hits: [{ ...parent, threadMembers: [child] }],
  });
  expect(element('result-count', HTMLElement).textContent).toBe('1スレッド（2通）');
  const badge = document.querySelector<HTMLButtonElement>('.thread-badge');
  if (!badge) throw new Error('missing_thread_badge');
  expect(badge.textContent).toBe('ほか1通のスレッドを表示');
  expect(document.querySelectorAll('.result-open')).toHaveLength(1);
  badge.click();
  expect(badge.getAttribute('aria-expanded')).toBe('true');
  const nestedRow = document.querySelector<HTMLElement>('.thread-members [data-doc-id="older"]');
  expect(nestedRow?.dataset.threadDepth).toBe('9');
  expect(nestedRow?.style.marginInlineStart).toBe('5.5rem');
  expect(badge.textContent).toBe('スレッドを折りたたむ');
  badge.click();
  expect(document.querySelector<HTMLElement>('.thread-members')?.hidden).toBe(true);
  group.click();
  expect(group.checked).toBe(false);
  expect(window.localStorage.getItem('thunder-ja-search.group-threads')).toBe('false');
});

it('renders a selected full preview as text, jumps to another match and opens the selected email on Enter', async () => {
  const { worker, api } = await mountSearch();
  expect(element('preview-body', HTMLElement).textContent).toBe(localized('previewEmptyPrompt'));
  expect(element('preview-prev', HTMLButtonElement).textContent).toBe('↑ 前の一致');
  expect(element('preview-next', HTMLButtonElement).textContent).toBe('↓ 次の一致');
  const previewPane = element('document-preview', HTMLElement);
  const animate = vi.spyOn(previewPane, 'scrollTo');
  worker.respond(worker.currentRequestId(), page());
  const row = document.querySelector<HTMLButtonElement>('.result-open');
  if (!row) throw new Error('missing_preview_fixture');
  row.click();
  const request = worker.messages.find((m) => m.type === 'search.previewDocument');
  expect(request?.payload).toMatchObject({ docId: 'artificial-1' });
  worker.dispatchEvent(
    new MessageEvent('message', {
      data: {
        version: 1,
        type: 'search.document',
        requestId: request?.requestId,
        payload: {
          docId: 'artificial-1',
          subject: '人工件名',
          sender: 'A',
          recipients: 'B',
          cc: 'C',
          bcc: 'D',
          subjectHighlights: [{ startUtf16: 2, endUtf16: 4 }],
          senderHighlights: [{ startUtf16: 0, endUtf16: 1 }],
          recipientsHighlights: [{ startUtf16: 0, endUtf16: 1 }],
          ccHighlights: [{ startUtf16: 0, endUtf16: 1 }],
          bccHighlights: [{ startUtf16: 0, endUtf16: 1 }],
          legacyRecipients: false,
          sentAtMs: null,
          attachments: ['人工.txt'],
          text: '<img>二 二',
          ranges: [
            { startUtf16: 5, endUtf16: 6 },
            { startUtf16: 7, endUtf16: 8 },
          ],
          firstMatch: 1,
          highlightsTruncated: true,
          onlyQuoted: false,
          bodyState: 'ready',
        },
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(element('filter-folder', HTMLSelectElement).textContent).toContain(
    '受信トレイ / 重要案件 / 人工フォルダー',
  );
  expect(element('preview-meta', HTMLElement).textContent).toContain(
    '受信トレイ / 重要案件 / 人工フォルダー',
  );
  expect(element('preview-meta', HTMLElement).textContent).toContain('Cc：C');
  expect(document.querySelector('#preview-body img')).toBeNull();
  expect(element('preview-position', HTMLElement).textContent).toBe(
    localized('previewMatchPosition', ['2', '2']) + localized('previewTruncatedNote', '300'),
  );
  expect(document.querySelector('#preview-title mark')?.textContent).toBe('件名');
  expect([...document.querySelectorAll('#preview-meta mark')].map((m) => m.textContent)).toEqual([
    'A',
    'B',
    'C',
    'D',
  ]);
  expect(animate).not.toHaveBeenCalled();
  element('preview-next', HTMLButtonElement).click();
  expect(animate).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' }));
  expect(element('preview-position', HTMLElement).textContent).toContain('1 / 2');
  expect(api.requests.filter((r) => r.type === 'message.open')).toHaveLength(0);
  row.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  expect(api.requests.filter((r) => r.type === 'message.open')).toHaveLength(1);
});

describe('keyboard layers in the search tab', () => {
  function needed<T>(value: T | null | undefined): T {
    if (value == null) throw Error('missing_keyboard_fixture');
    return value;
  }
  function press(target: Element, key: string, options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it('moves between the preview, result list, and search without closing a wide pane', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), page());
    const row = needed(document.querySelector<HTMLButtonElement>('.result-open'));
    const body = element('preview-body', HTMLElement),
      pane = element('document-preview', HTMLElement);
    row.click();
    body.focus();
    expect(press(body, 'Escape')).toBe(true);
    expect(document.activeElement).toBe(row);
    expect(pane.hidden).toBe(false);
    expect(press(row, 'Escape')).toBe(true);
    expect(document.activeElement).toBe(element('query', HTMLInputElement));
  });

  it('starts with the laptop sidebar collapsed and preserves explicit choices across preview toggles', async () => {
    const size = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1024);
    try {
      const { worker, api } = await mountSearch();
      worker.respond(worker.currentRequestId(), page());
      const filters = element('toggle-filters', HTMLButtonElement);
      const toggle = element('preview-toggle', HTMLButtonElement);
      const row = needed(document.querySelector<HTMLButtonElement>('.result-open'));
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
      expect(filters.getAttribute('aria-expanded')).toBe('false');
      filters.click();
      row.click();
      expect(toggle.textContent).toBe(localized('hidePreview'));
      expect(filters.getAttribute('aria-expanded')).toBe('true');
      row.click();
      expect(filters.getAttribute('aria-expanded')).toBe('true');
      toggle.click();
      expect(toggle.textContent).toBe(localized('showPreview'));
      row.click();
      expect(api.requests.filter((r) => r.type === 'message.open')).toHaveLength(1);
      expect(element('document-preview', HTMLElement).hidden).toBe(true);
      toggle.click();
      expect(toggle.getAttribute('aria-pressed')).toBe('true');
      expect(filters.getAttribute('aria-expanded')).toBe('true');
    } finally {
      size.mockRestore();
    }
  });

  it('closes only the narrow preview and suppresses global shortcuts inside it', async () => {
    const size = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800);
    try {
      const { worker } = await mountSearch();
      worker.respond(worker.currentRequestId(), page());
      const row = needed(document.querySelector<HTMLButtonElement>('.result-open'));
      row.click();
      const close = element('preview-close', HTMLButtonElement);
      expect(document.activeElement).toBe(close);
      expect(press(close, 'k', { ctrlKey: true })).toBe(false);
      expect(press(close, 'Escape')).toBe(true);
      expect(element('document-preview', HTMLElement).hidden).toBe(true);
      expect(document.activeElement).toBe(row);
    } finally {
      size.mockRestore();
    }
  });

  it('cycles suggestions on the query and inserts the highlighted candidate', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), page());
    const query = element('query', HTMLInputElement);
    const list = element('query-suggestions', HTMLElement);
    const suggest = () => {
      query.focus();
      query.value = 'peri';
      query.setSelectionRange(4, 4);
      query.dispatchEvent(new Event('input', { bubbles: true }));
    };
    suggest();
    expect(list.children).toHaveLength(3);
    press(query, 'ArrowUp');
    expect(list.lastElementChild?.getAttribute('aria-selected')).toBe('true');
    press(query, 'ArrowDown');
    press(query, 'ArrowDown');
    expect(document.activeElement).toBe(query);
    const active = list.querySelector('.is-active');
    expect(active?.id).toBe(query.getAttribute('aria-activedescendant'));
    const expected = active?.textContent;
    expect(press(query, 'Enter')).toBe(true);
    expect(query.value).toBe(expected);
    expect(query.value).toBe('期間：過去7日');
    expect(list.hidden).toBe(true);
    suggest();
    expect(press(query, 'Escape')).toBe(true);
    expect(query.value).toBe('peri');
    expect(query.hasAttribute('aria-activedescendant')).toBe(false);
    expect(document.activeElement).toBe(query);
  });

  it('commits a valid pill on blur and cancels an invalid value without moving focus', async () => {
    const { worker } = await mountSearch();
    const query = element('query', HTMLInputElement);
    query.value = '期間：先月 件名：会議';
    element('search-button', HTMLButtonElement).click();
    const pills = element('query-pills', HTMLElement);
    const edit = () => {
      pills.querySelector<HTMLButtonElement>('button')?.click();
      return needed(pills.querySelector('input'));
    };
    let field = edit();
    field.value = '今月';
    const confirm = needed(pills.querySelector<HTMLButtonElement>('.query-pill button'));
    confirm.focus();
    expect(pills.contains(field)).toBe(true);
    const nextPill = needed(
      pills.querySelector<HTMLButtonElement>('.query-pill:nth-child(2) button'),
    );
    nextPill.focus();
    expect(document.activeElement).toBe(nextPill);
    expect(pills.querySelector('input')).toBeNull();
    expect(worker.starts().at(-1)?.payload).toMatchObject({ text: '期間：今月 件名：会議' });
    field = edit();
    field.value = 'invalid';
    query.focus();
    expect(document.activeElement).toBe(query);
    expect(pills.querySelector('input')).toBeNull();
    expect(pills.textContent).toContain('期間：今月');
  });

  it('moves to the query using slash or Ctrl+K and leaves typing and modal dialogs alone', async () => {
    await mountSearch();
    const query = element('query', HTMLInputElement),
      open = element('open-query-guide', HTMLButtonElement);
    open.focus();
    expect(press(open, '/')).toBe(true);
    expect(document.activeElement).toBe(query);
    expect(press(query, '/')).toBe(false);
    query.setSelectionRange(1, 1);
    open.focus();
    expect(press(open, 'k', { ctrlKey: true })).toBe(true);
    expect(query.selectionStart).toBe(0);
    expect(query.selectionEnd).toBe(query.value.length);
    open.focus();
    expect(press(open, 'k', { ctrlKey: true, isComposing: true })).toBe(false);
    const guide = element('query-guide', HTMLDialogElement);
    guide.setAttribute('open', '');
    expect(press(open, '/')).toBe(false);
    expect(document.activeElement).toBe(open);
  });

  it('expands a thread, returns from a child and folds the parent with the arrow keys', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [{ ...page('parent').hits[0], threadMembers: page('reply').hits }],
    });
    const row = needed(document.querySelector<HTMLButtonElement>('.result-open'));
    const badge = needed(document.querySelector<HTMLButtonElement>('.thread-badge'));
    row.focus();
    press(row, 'ArrowRight');
    expect(badge.getAttribute('aria-expanded')).toBe('true');
    const child = needed(document.querySelector<HTMLButtonElement>('.thread-members .result-open'));
    child.focus();
    press(child, 'ArrowLeft');
    expect(document.activeElement).toBe(row);
    press(row, 'ArrowLeft');
    expect(badge.getAttribute('aria-expanded')).toBe('false');
  });

  it('navigates related actions without taking arrow keys away from an alias input', async () => {
    const { worker } = await mountSearch();
    worker.respond(worker.currentRequestId(), {
      ...page(),
      hits: [{ ...page().hits[0], senderAddresses: ['sender@example.invalid'] }],
    });
    const panel = needed(document.querySelector<HTMLElement>('.related-panel'));
    panel.matches = () => false;
    panel.showPopover = vi.fn();
    panel.hidePopover = vi.fn();
    const trigger = needed(document.querySelector<HTMLButtonElement>('.related-trigger'));
    trigger.click();
    const buttons = [...panel.querySelectorAll('button')];
    press(needed(buttons[0]), 'ArrowUp');
    expect(document.activeElement).toBe(buttons.at(-1));
    press(needed(buttons.at(-1)), 'Home');
    expect(document.activeElement).toBe(buttons[0]);
    press(needed(buttons[0]), 'End');
    buttons.at(-1)?.click();
    const input = needed(panel.querySelector('input'));
    expect(press(input, 'ArrowDown')).toBe(false);
    expect(press(input, 'Escape')).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });
});
