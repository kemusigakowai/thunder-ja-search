// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":false,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localized } from './localized';
import { decodeSettings } from '../../../src/ui/shared/view-models';
import { cleanupControllers, element, mountOptions, status } from './controller-harness';

afterEach(cleanupControllers);

describe('OptionsPageController DOM contracts', () => {
  it('opens index management for recovery and limits the list of failed folders', async () => {
    const previous = window.location.href;
    try {
      window.history.replaceState(null, '', '#index-settings');
      await mountOptions('text', {
        ...status,
        isPaused: true,
        pauseReason: 'error',
        lastErrorCode: 'folder_scan_failed',
        failedFolders: ['One', 'Two', 'Three', 'Four'].map((folderName, i) => ({
          folderKey: String(i),
          folderName,
          code: i === 1 ? 'folder_missing' : 'folder_scan_failed',
          failedAtMs: 1,
        })),
      });
      expect(element('panel-maintenance', HTMLElement).hidden).toBe(false);
      expect(document.activeElement).toBe(element('resume-index', HTMLButtonElement));
      const text = element('index-status', HTMLElement).textContent;
      expect(text).toContain('One、Two（見つかりません）、Three、ほか1フォルダー');
      expect(text).not.toContain('Four');
    } finally {
      window.history.replaceState(null, '', previous);
    }
  });

  it('opens the linked contact setting without requesting permission', async () => {
    const previous = window.location.href;
    try {
      window.history.replaceState(null, '', '#contacts-settings');
      const { api } = await mountOptions();
      const contact = element('enable-contacts', HTMLInputElement);
      expect(element('panel-defaults', HTMLElement).hidden).toBe(false);
      expect(document.activeElement).toBe(contact);
      expect(api.request).not.toHaveBeenCalled();
      window.history.replaceState(null, '', '#content-level');
      window.dispatchEvent(new Event('hashchange'));
      expect(document.activeElement).toBe(element('content-level', HTMLSelectElement));
    } finally {
      window.history.replaceState(null, '', previous);
    }
  });

  it('shows nonzero retrieval problems and omits counts for absent problems', async () => {
    await mountOptions('ngram', {
      ...status,
      documentCount: 4,
      pendingCount: 1,
      failedCount: 1,
      retryWaitingCount: 1,
    });
    const summary = element('index-status', HTMLElement).textContent;
    expect(summary).toContain('4通を検索できます。本文の読み込みを待っているメールが1通あります。');
    expect(summary).toContain(
      '本文を取得できなかったメールが1通あります。「再試行」で取得をやり直せます。',
    );
    expect(summary).toContain('再試行待ち 1通。');
    expect(summary).not.toContain('暗号化');
  });

  it('does not rebuild when the explicit confirmation is cancelled', async () => {
    const { api } = await mountOptions();
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    element('rebuild-index', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.requests.some((request) => request.type === 'index.rebuild')).toBe(false);
  });

  it('copies only support fields on explicit click, stripping control chars and adding contentLevel', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await mountOptions('ngram', {
      ...status,
      contentLevel: 'files',
      documentCount: 7,
      storageBackend: 'indexeddb',
      lastErrorCode: 'Private mailbox name',
    });
    expect(element('app-version', HTMLElement).textContent).toBe('v12.34.5');
    expect(element('diagnostics-version', HTMLElement).textContent).toBe('バージョン：12.34.5');
    expect(writeText).not.toHaveBeenCalled();
    element('diagnostics-copy', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText.mock.calls[0]?.[0]).toBe(
      'Thunder JA Search 12.34.5 / storage: indexeddb / level: files / docs: 7 / pending: 0 / failed: 0 / error: unknown',
    );
    expect(element('notice', HTMLElement).textContent).toBe('環境情報をコピーしました。');
    writeText.mockRejectedValueOnce(new Error('private clipboard failure'));
    element('diagnostics-copy', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(element('notice', HTMLElement).textContent).toBe('コピーできませんでした。');
  });

  it('sanitizes browser and os strings in readApplicationInfo', async () => {
    const { readApplicationInfo } = await import('../../../src/ui/options/support-environment');
    const longName = 'Thunderbird\r\n\tCustom\u0000Build ' + 'X'.repeat(150);
    vi.stubGlobal('messenger', {
      runtime: {
        getBrowserInfo: async () => ({ name: longName, version: '140.0\ninjected: fake' }),
        getPlatformInfo: async () => ({ os: 'linux\r\nsecret' }),
      },
    });
    const info = await readApplicationInfo('0.18.2');
    expect(info.extensionVersion).toBe('0.18.2');
    expect(info.browser).not.toMatch(/[\r\n\t\u0000]/u);
    expect(info.browser?.length).toBeLessThanOrEqual(120);
    expect(info.browser?.startsWith('Thunderbird Custom Build ')).toBe(true);
    expect(info.os).toBe('linux secret');
  });

  it('exports fresh anonymous diagnostics and delays Blob URL revocation', async () => {
    const { api } = await mountOptions('ngram', {
      ...status,
      storageBackend: 'sqlite',
      lastErrorCode: 'example@private.invalid',
    });
    api.setIndexStatus({
      ...status,
      storageBackend: 'sqlite',
      contentLevel: 'files',
      fileCoverage: { checked: 4, pending: 2, partial: 1 },
      documentCount: 10,
      readyCount: 6,
      pendingCount: 1,
      failedCount: 1,
      encryptedCount: 1,
      unavailableCount: 1,
      recheckFailedCount: 2,
      retryWaitingCount: 3,
      phase: 'fetching',
      isRunning: false,
      isPaused: true,
      pauseReason: 'error',
      consecutiveErrors: 2,
      failedFolders: [
        {
          folderKey: 'account://secret@private.invalid/極秘案件',
          folderName: '極秘案件フォルダー',
          code: 'folder_scan_failed',
          failedAtMs: 100,
        },
      ],
      pendingClearBackends: ['indexeddb'],
      lastErrorCode: 'example@private.invalid',
    });
    const createObjectUrl = vi.fn((_blob: Blob | MediaSource) => 'blob:artificial');
    const revokeObjectUrl = vi.fn();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectUrl);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectUrl);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    expect(click).not.toHaveBeenCalled();
    element('diagnostics-export', HTMLButtonElement).click();
    // With 0 open search tabs, collection finishes right after the 80ms discovery window.
    await vi.advanceTimersByTimeAsync(100);
    expect(click).toHaveBeenCalledOnce();
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(api.requests.some((request) => request.type === 'index.status')).toBe(true);
    const blob = createObjectUrl.mock.calls[0]?.[0];
    if (!(blob instanceof Blob)) throw Error('missing_diagnostics_blob');
    const output = await blob.text();
    expect(JSON.parse(output).environment).toEqual({
      extensionVersion: '12.34.5',
      storageBackend: 'sqlite',
      contentLevel: 'files',
      fileCoverage: { checked: 4, pending: 2, partial: 1 },
      docs: 10,
      ready: 6,
      pending: 1,
      failed: 1,
      encrypted: 1,
      unavailable: 1,
      recheckFailed: 2,
      retryWaiting: 3,
      phase: 'fetching',
      isRunning: false,
      isPaused: true,
      pauseReason: 'error',
      consecutiveErrors: 2,
      failedFolderCount: 1,
      pendingClearBackends: ['indexeddb'],
      lastErrorCode: 'unknown',
    });
    expect(output).not.toContain('example@private.invalid');
    expect(output).not.toContain('極秘案件');
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(revokeObjectUrl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:artificial');
  });

  it('releases the diagnostics Blob and removes the link when the download fails', async () => {
    await mountOptions();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:failed-export');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw Error('download unavailable');
    });
    element('diagnostics-export', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(100);
    expect(revoke).toHaveBeenCalledWith('blob:failed-export');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('defaults a legacy settings response to text and rejects an invalid strategy', () => {
    expect(decodeSettings({ mode: 'normalized', useContacts: false }).indexStrategy).toBe('text');
    expect(() =>
      decodeSettings({ mode: 'normalized', indexStrategy: 'unsupported', useContacts: false }),
    ).toThrow('invalid_response');
  });

  it('hides the strategy choice and uses automatic indexing when settings are saved', async () => {
    const { api } = await mountOptions();
    expect(document.getElementById('index-strategy')).toBeNull();
    element('default-mode', HTMLSelectElement).value = 'literal';
    element('default-mode', HTMLSelectElement).dispatchEvent(
      new Event('change', { bubbles: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(
      api.requests.filter((request) => request.type === 'settings.update').at(-1)?.payload,
    ).toEqual({ mode: 'literal' });
  });

  it('keeps the search link visible and switches settings panels using the keyboard', async () => {
    await mountOptions('ngram', { ...status, readyCount: 0, pendingCount: 2, isRunning: true });
    const open = element('open-search', HTMLAnchorElement);
    expect(open.hidden).toBe(false);
    expect(open.getAttribute('href')).toBe('search.html');
    expect(
      document.querySelector('iframe, details details, #diagnostics-output, #file-coverage'),
    ).toBeNull();
    const scopeTab = element('tab-scope', HTMLButtonElement);
    scopeTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(element('panel-defaults', HTMLElement).hidden).toBe(false);
    expect(document.activeElement).toBe(element('tab-defaults', HTMLButtonElement));
    expect(element('coverage-status', HTMLElement).hidden).toBe(true);
    expect(element('retry-index', HTMLButtonElement).disabled).toBe(true);
  });

  it('dismisses a successful settings toast and keeps an error until dismissed', async () => {
    const { controller } = await mountOptions();
    const toast = element('settings-toast', HTMLElement);
    controller.showFeedback('Saved');
    expect(toast.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(3500);
    expect(toast.hidden).toBe(true);
    controller.showFeedback('Failed', 'error');
    await vi.advanceTimersByTimeAsync(3500);
    expect(toast.hidden).toBe(false);
    element('dismiss-notice', HTMLButtonElement).click();
    expect(toast.hidden).toBe(true);
  });

  it('opens the dedicated search page after the first folder is saved, even before indexing', async () => {
    await mountOptions('ngram', { ...status, documentCount: 0, readyCount: 0 }, [
      {
        folderKey: 'initial-inbox',
        accountName: '人工',
        name: '受信トレイ',
        specialUse: ['inbox'],
        isSelected: false,
      },
    ]);
    expect(document.getElementById('refresh-folders')).toBeNull();
    const open = element('open-search', HTMLAnchorElement);
    expect(open.classList.contains('scope-empty')).toBe(true);
    element('add-inbox', HTMLButtonElement).click();
    element('save-scope', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    expect(open.hidden).toBe(false);
    expect(document.activeElement).toBe(open);
    expect(element('notice', HTMLElement).textContent).toBe('保存しました。');
  });

  it('puts file coverage under index status and enables retry for unavailable bodies', async () => {
    await mountOptions('ngram', {
      ...status,
      contentLevel: 'files',
      fileCoverage: { checked: 4, partial: 1, pending: 2 },
      isRunning: true,
      recheckFailedCount: 1,
      unavailableCount: 1,
    });
    const progress = element('index-status', HTMLElement).textContent;
    expect(progress).toContain(localized('indexCheckingNew', '2'));
    expect(progress).not.toContain('再確認');
    const coverage = element('coverage-status', HTMLElement);
    expect(coverage.hidden).toBe(false);
    expect(coverage.parentElement).toBe(element('index-status', HTMLElement).parentElement);
    expect(coverage.textContent).toBe(localized('fileCoverage', '4'));
    expect(element('retry-index', HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps individual edits across filters and tab changes before applying the selection once', async () => {
    const folder = (key: string, accountId: string, path: string, specialUse: string[] = []) => ({
      folderKey: key,
      accountId,
      accountName: accountId,
      path,
      name: path.slice(1).replaceAll('/', ' / '),
      specialUse,
      isSelected: key === 'old',
    });
    const { api } = await mountOptions('text', status, [
      folder('old', 'a', '/保存'),
      folder('in', 'a', '/受信箱', ['inbox']),
      folder('child', 'a', '/受信箱/分析'),
      folder('sent', 'a', '/送信', ['sent']),
      folder('other', 'b', '/受信箱', ['inbox']),
    ]);
    const account = element('scope-account', HTMLSelectElement);
    account.value = 'a';
    account.dispatchEvent(new Event('change'));
    element('add-inbox', HTMLButtonElement).click();
    const row = document
      .querySelector<HTMLInputElement>('input[value="in"]')
      ?.closest('.folder-entry');
    row?.querySelector('button')?.click();
    element('add-standard', HTMLButtonElement).click();
    const filter = element('folder-filter', HTMLInputElement);
    filter.value = '分析';
    filter.dispatchEvent(new Event('input'));
    expect(document.querySelectorAll('.folder-entry:not([hidden])')).toHaveLength(1);
    element('tab-defaults', HTMLButtonElement).click();
    element('tab-scope', HTMLButtonElement).click();
    filter.value = '';
    filter.dispatchEvent(new Event('input'));
    element('only-selected', HTMLInputElement).click();
    expect(document.querySelectorAll('.folder-entry:not([hidden])')).toHaveLength(4);
    expect(api.requests.filter((r) => r.type === 'scope.replace')).toHaveLength(0);
    expect(element('save-scope', HTMLButtonElement).textContent).toContain('4フォルダー');
    element('save-scope', HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);
    const sent = api.requests.filter((r) => r.type === 'scope.replace');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toEqual({
      folderKeys: ['old', 'in', 'child', 'sent'],
      expectedFolderKeys: ['old'],
      contentLevel: 'files',
      expectedContentLevel: 'files',
      includeFileCoverage: true,
    });
    expect(document.activeElement).toBe(element('open-search', HTMLAnchorElement));
    expect(element('notice', HTMLElement).textContent).toBe('保存しました。');
    expect(element('save-scope', HTMLButtonElement).disabled).toBe(true);
  });

  it('requests contacts permission only after the checkbox action, then clears data before removing permission', async () => {
    const { api } = await mountOptions();
    expect(api.request).not.toHaveBeenCalled();
    const checkbox = element('enable-contacts', HTMLInputElement);
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    expect(api.request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.requests.some((request) => request.type === 'contacts.refresh')).toBe(true);
    expect(
      api.requests.filter((request) => request.type === 'settings.update').at(-1)?.payload,
    ).toMatchObject({ useContacts: true });
    expect(checkbox.checked).toBe(true);
    expect(element('notice', HTMLElement).textContent).toBe('連絡先を1件取得しました。');
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(
      api.requests.filter((request) => request.type === 'settings.update').at(-1)?.payload,
    ).toMatchObject({ useContacts: false });
    expect(api.requests.at(-1)?.type).toBe('contacts.clear');
    expect(api.remove).toHaveBeenCalledOnce();
    expect(checkbox.checked).toBe(false);
  });
});
