import { formatEnvironment, readApplicationInfo, supportEnvironment } from './support-environment';
import { collectSearchDiagnostics } from '../shared/search-diagnostics';
import type { AppSettings } from '../../domain/models';
import {
  errorMessage,
  localizePage,
  formatFileCoverage,
  message,
  renderIndexStatus,
  requireElement,
  runUiOperation,
} from '../shared/dom';
import { RuntimeFailure } from '../shared/runtime-client';
import type { PermissionsClient } from '../shared/permissions-client';
import type { RuntimeClient } from '../shared/runtime-client';
import {
  decodeContactCount,
  decodeDiagnostics,
  decodeFolderChoices,
  decodeIndexStatus,
  decodeInitialState,
  decodeSettings,
} from '../shared/view-models';
import { FolderPicker } from './options-view';
import type { IndexStatus } from '../shared/view-models';

const statusOptions = { includeFileCoverage: true };

/** 対象フォルダーの確定と、利用者の操作による任意権限の管理を行う。 */
export class OptionsPageController {
  private readonly listeners = new AbortController();
  private isDisposed = false;
  private isBusy = false;
  private hasContactsPermission = false;
  private pollingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly scopeForm: HTMLFormElement;
  private readonly picker: FolderPicker;
  private readonly openSearch: HTMLAnchorElement;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private readonly retryButton: HTMLButtonElement;
  private readonly defaultExcludeQuotes: HTMLInputElement;
  private readonly defaultExcludeSignatures: HTMLInputElement;
  private readonly defaultUseRomaji: HTMLInputElement;
  private readonly modeSelect: HTMLSelectElement;
  private readonly pageSizeSelect: HTMLSelectElement;
  private readonly contactsCheck: HTMLInputElement;
  private readonly statusElement: HTMLElement;
  private readonly notice: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly resumeButton: HTMLButtonElement;
  private readonly contactsRefreshButton: HTMLButtonElement;
  private readonly diagnosticsExportButton: HTMLButtonElement;
  private status: IndexStatus | null = null;
  private application: Awaited<ReturnType<typeof readApplicationInfo>> | null = null;

  constructor(
    private readonly document: Document,
    private readonly runtime: RuntimeClient,
    private readonly permissions: PermissionsClient,
  ) {
    this.scopeForm = requireElement(document, 'scope-form', HTMLFormElement);
    this.picker = new FolderPicker(document, this.listeners.signal);
    this.openSearch = requireElement(document, 'open-search', HTMLAnchorElement);
    this.bindTabs();
    document
      .getElementById('dismiss-notice')
      ?.addEventListener('click', () => this.showFeedback(''), { signal: this.listeners.signal });
    this.retryButton = requireElement(document, 'retry-index', HTMLButtonElement);
    this.defaultExcludeQuotes = requireElement(
      document,
      'default-exclude-quotes',
      HTMLInputElement,
    );
    this.defaultExcludeSignatures = requireElement(
      document,
      'default-exclude-signatures',
      HTMLInputElement,
    );
    this.defaultUseRomaji = requireElement(document, 'default-use-romaji', HTMLInputElement);
    this.modeSelect = requireElement(document, 'default-mode', HTMLSelectElement);
    this.pageSizeSelect = requireElement(document, 'page-size', HTMLSelectElement);
    this.contactsCheck = requireElement(document, 'enable-contacts', HTMLInputElement);
    this.statusElement = requireElement(document, 'index-status', HTMLElement);
    this.notice = requireElement(document, 'notice', HTMLElement);
    this.pauseButton = requireElement(document, 'pause-index', HTMLButtonElement);
    this.resumeButton = requireElement(document, 'resume-index', HTMLButtonElement);
    this.contactsRefreshButton = requireElement(document, 'refresh-contacts', HTMLButtonElement);
    this.diagnosticsExportButton = requireElement(
      document,
      'diagnostics-export',
      HTMLButtonElement,
    );
  }

  async mount(): Promise<void> {
    localizePage(this.document);
    const version = messenger.runtime.getManifest().version;
    requireElement(this.document, 'app-version', HTMLElement).textContent = 'v' + version;
    requireElement(this.document, 'diagnostics-version', HTMLElement).textContent = message(
      'versionLabel',
      version,
    );
    const [initial, permission, application] = await Promise.all([
      this.runtime.request('app.initialize', statusOptions, decodeInitialState),
      this.permissions.hasContacts(),
      readApplicationInfo(version),
    ]);
    if (this.isDisposed) return;
    this.application = application;
    this.hasContactsPermission = permission;
    this.modeSelect.value = initial.settings.mode;
    this.defaultExcludeQuotes.checked = initial.settings.defaultExcludeQuotes === true;
    this.defaultExcludeSignatures.checked = initial.settings.defaultExcludeSignatures === true;
    this.defaultUseRomaji.checked = initial.settings.defaultUseRomaji === true;
    this.pageSizeSelect.value = String(initial.settings.pageSize);
    this.contactsCheck.checked = initial.settings.useContacts && permission;
    this.picker.setLevel(
      initial.status.contentLevel ?? (initial.scope.some((f) => f.isSelected) ? 'files' : 'body'),
    );
    this.picker.update(initial.scope);
    this.openSearch.classList.toggle('scope-empty', this.picker.savedKeys.length === 0);
    this.setStatus(initial.status);
    this.bindEvents();
    this.setBusy(false);
    this.focusLinkedSetting();
    this.scheduleStatusPoll();
  }

  private selectPanel(id: string): void {
    for (const tab of this.document.querySelectorAll<HTMLButtonElement>('[role="tab"]')) {
      const panel = this.document.getElementById(tab.getAttribute('aria-controls') ?? '');
      if (!panel) continue;
      const selected = panel.id === id;
      panel.hidden = !selected;
      tab.tabIndex = selected ? 0 : -1;
      tab.setAttribute('aria-selected', String(selected));
    }
  }

  private bindTabs(): void {
    const tabs = Array.from(this.document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const options = { signal: this.listeners.signal };
    const media = this.document.defaultView?.matchMedia('(max-width: 700px)');
    const orient = () =>
      this.document
        .querySelector('[role="tablist"]')
        ?.setAttribute('aria-orientation', media?.matches ? 'horizontal' : 'vertical');
    orient();
    media?.addEventListener('change', orient, options);
    tabs.forEach((tab, index) => {
      tab.addEventListener(
        'click',
        () => this.selectPanel(tab.getAttribute('aria-controls') ?? ''),
        options,
      );
      tab.addEventListener(
        'keydown',
        (event) => {
          const previous = (index + tabs.length - 1) % tabs.length;
          const following = (index + 1) % tabs.length;
          const destinations: Record<string, number> = {
            Home: 0,
            End: tabs.length - 1,
            ArrowUp: previous,
            ArrowLeft: previous,
            ArrowDown: following,
            ArrowRight: following,
          };
          const next = destinations[event.key];
          if (typeof next !== 'number') return;
          event.preventDefault();
          tabs[next]?.click();
          tabs[next]?.focus();
        },
        options,
      );
    });
  }

  showFeedback(text: string, kind: 'success' | 'error' | 'working' = 'success'): void {
    if (this.isDisposed) return;
    clearTimeout(this.noticeTimer);
    this.notice.textContent = text;
    const box = requireElement(this.document, 'settings-toast', HTMLElement);
    box.classList.remove('fading');
    box.hidden = !text;
    box.dataset.kind = kind;
    requireElement(this.document, 'dismiss-notice', HTMLButtonElement).hidden = kind !== 'error';
    if (text && kind === 'success')
      this.noticeTimer = setTimeout(() => {
        box.classList.add('fading');
        this.noticeTimer = setTimeout(() => this.showFeedback(''), 200);
      }, 3300);
  }

  private focusLinkedSetting(): void {
    const hash = this.document.defaultView?.location.hash;
    const targetId =
      hash === '#contacts-settings'
        ? 'enable-contacts'
        : hash === '#index-settings'
          ? this.resumeButton.disabled
            ? 'index-heading'
            : 'resume-index'
          : hash === '#content-level'
            ? 'content-level'
            : null;
    if (!targetId) return;
    const target = this.document.getElementById(targetId);
    const panel = target?.closest('[role="tabpanel"]');
    if (panel) this.selectPanel(panel.id);
    target?.focus();
  }

  private bindEvents(): void {
    const options = { signal: this.listeners.signal };
    this.document.defaultView?.addEventListener(
      'hashchange',
      () => this.focusLinkedSetting(),
      options,
    );
    this.scopeForm.addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        if (!this.isBusy && this.picker.changed) this.runOperation(this.replaceScope());
      },
      options,
    );
    for (const [key, control] of [
      ['mode', this.modeSelect],
      ['pageSize', this.pageSizeSelect],
      ['defaultExcludeQuotes', this.defaultExcludeQuotes],
      ['defaultExcludeSignatures', this.defaultExcludeSignatures],
      ['defaultUseRomaji', this.defaultUseRomaji],
    ] as const) {
      control.addEventListener(
        'change',
        () => {
          if (this.isBusy) return;
          const value =
            control instanceof HTMLInputElement
              ? control.checked
              : key === 'pageSize'
                ? Number(control.value)
                : control.value;
          this.runOperation(this.saveSettings({ [key]: value }));
        },
        options,
      );
    }
    this.contactsCheck.addEventListener(
      'change',
      () => {
        if (this.isBusy) return;
        // permissions.requestを利用者のジェスチャーが有効なイベント内で開始する。
        const granted = this.contactsCheck.checked ? this.permissions.requestContacts() : null;
        this.runOperation(this.changeContacts(granted));
      },
      options,
    );
    this.pauseButton.addEventListener(
      'click',
      () => this.runOperation(this.indexAction('index.pause')),
      options,
    );
    this.resumeButton.addEventListener(
      'click',
      () => this.runOperation(this.indexAction('index.resume')),
      options,
    );
    this.retryButton.addEventListener(
      'click',
      () => this.runOperation(this.indexAction('index.retry')),
      options,
    );
    requireElement(this.document, 'rebuild-index', HTMLButtonElement).addEventListener(
      'click',
      () => {
        if (this.document.defaultView?.confirm(message('rebuildConfirm'))) {
          this.runOperation(this.indexAction('index.rebuild'));
        }
      },
      options,
    );
    requireElement(this.document, 'clear-index', HTMLButtonElement).addEventListener(
      'click',
      () => {
        if (this.document.defaultView?.confirm(message('clearConfirm'))) {
          this.runOperation(this.clearIndex());
        }
      },
      options,
    );
    this.contactsRefreshButton.addEventListener(
      'click',
      () => {
        this.runOperation(this.refreshContacts());
      },
      options,
    );
    requireElement(this.document, 'diagnostics-copy', HTMLButtonElement).addEventListener(
      'click',
      () => void this.copyEnvironment(),
      options,
    );
    this.diagnosticsExportButton.addEventListener(
      'click',
      () => this.runOperation(this.exportDiagnostics()),
      options,
    );
  }

  private runOperation(operation: Promise<unknown>): void {
    if (this.isDisposed) return;
    this.setBusy(true);
    this.showFeedback(message('working'), 'working');
    runUiOperation(
      operation.finally(() => {
        if (this.isDisposed) return;
        this.setBusy(false);
        if (this.notice.textContent === message('working')) this.showFeedback('');
      }),
      (error) => this.showError(error),
    );
  }

  private setBusy(isBusy: boolean): void {
    this.isBusy = isBusy;
    for (const element of this.document.querySelectorAll<
      HTMLButtonElement | HTMLInputElement | HTMLSelectElement
    >('[role="tabpanel"] button, [role="tabpanel"] input, [role="tabpanel"] select')) {
      element.disabled = isBusy;
    }
    this.picker.draw(isBusy);
    this.setIndexButtons();
    this.contactsRefreshButton.disabled =
      isBusy || !this.hasContactsPermission || !this.contactsCheck.checked;
  }

  private async replaceScope(): Promise<void> {
    const folderKeys = this.picker.keys;
    const status = await this.runtime.request(
      'scope.replace',
      {
        folderKeys,
        expectedFolderKeys: this.picker.savedKeys,
        contentLevel: this.picker.contentLevel,
        expectedContentLevel: this.picker.savedLevel,
        ...statusOptions,
      },
      decodeIndexStatus,
    );
    if (this.isDisposed) return;
    this.picker.commit();
    this.openSearch.classList.toggle('scope-empty', folderKeys.length === 0);
    this.setStatus(status);
    this.showFeedback(message('settingsSaved'));
    if (folderKeys.length) {
      this.openSearch.focus();
    }
  }

  private async saveSettings(
    patch: Partial<AppSettings>,
    feedback = message('settingsSaved'),
  ): Promise<void> {
    const settings = await this.runtime.request('settings.update', patch, decodeSettings);
    if (this.isDisposed) return;
    this.modeSelect.value = settings.mode;
    this.pageSizeSelect.value = String(settings.pageSize);
    this.defaultExcludeQuotes.checked = settings.defaultExcludeQuotes === true;
    this.defaultExcludeSignatures.checked = settings.defaultExcludeSignatures === true;
    this.defaultUseRomaji.checked = settings.defaultUseRomaji === true;
    try {
      this.document.defaultView?.localStorage.setItem(
        'thunder-ja-search:page-size',
        String(settings.pageSize),
      );
    } catch {
      // Settings remain available from the background if cross-tab notifications are unavailable.
    }
    // Another settings tab may have granted access since this tab opened.
    if (settings.useContacts) this.hasContactsPermission = true;
    this.contactsCheck.checked = settings.useContacts;
    this.showFeedback(feedback);
  }

  private async changeContacts(granted: Promise<boolean> | null): Promise<void> {
    if (granted !== null) {
      try {
        if (!(await granted)) throw new RuntimeFailure('permission_denied');
        this.hasContactsPermission = true;
        const count = await this.runtime.request('contacts.refresh', {}, decodeContactCount);
        if (!this.isDisposed)
          await this.saveSettings({ useContacts: true }, message('contactsUpdated', String(count)));
      } catch (error: unknown) {
        this.contactsCheck.checked = false;
        throw error;
      }
      return;
    }
    // 先に照合を止めてから保存済みの連絡先を消し、最後に権限を解除する。
    await this.saveSettings({ useContacts: false });
    await this.runtime.request('contacts.clear', {}, decodeContactCount);
    const removed = await this.permissions.removeContacts();
    if (!removed && (await this.permissions.hasContacts()))
      throw new RuntimeFailure('permission_denied');
    this.hasContactsPermission = false;
    if (!this.isDisposed) this.showFeedback(message('contactsRemoved'));
  }

  private async refreshContacts(): Promise<void> {
    const contactCount = await this.runtime.request('contacts.refresh', {}, decodeContactCount);
    if (!this.isDisposed) this.showFeedback(message('contactsUpdated', String(contactCount)));
  }

  private async indexAction(type: string): Promise<void> {
    const status = await this.runtime.request(type, statusOptions, decodeIndexStatus);
    if (this.isDisposed) return;
    this.setStatus(status);
    this.showFeedback(
      message(
        type === 'index.rebuild'
          ? 'rebuildStarted'
          : type === 'index.retry'
            ? 'retryStarted'
            : type === 'index.pause'
              ? 'indexPaused'
              : 'indexResumed',
      ),
    );
  }

  private async clearIndex(): Promise<void> {
    const status = await this.runtime.request('index.clear', statusOptions, decodeIndexStatus);
    if (this.isDisposed) return;
    const folders = await this.runtime.request('scope.list', {}, decodeFolderChoices);
    if (this.isDisposed) return;
    if (status.contentLevel) this.picker.setLevel(status.contentLevel);
    this.picker.update(folders, false);
    this.openSearch.classList.toggle('scope-empty', this.picker.savedKeys.length === 0);
    this.setStatus(status);
    if (!this.isDisposed) {
      this.showFeedback(
        message(status.pendingClearBackends?.length ? 'indexClearedPartial' : 'indexCleared'),
      );
    }
  }

  private async copyEnvironment(): Promise<void> {
    if (!this.application || !this.status) return;
    try {
      // Call writeText in the button's activation task; no clipboard permission is needed.
      await navigator.clipboard.writeText(
        formatEnvironment(supportEnvironment(this.application, this.status)),
      );
      if (!this.isDisposed) this.showFeedback(message('diagnosticsCopied'));
    } catch {
      if (!this.isDisposed) this.showFeedback(message('diagnosticsCopyFailed'), 'error');
    }
  }

  private async exportDiagnostics(): Promise<void> {
    const [background, searchPages, status] = await Promise.all([
      this.runtime.request('diagnostics.read', {}, decodeDiagnostics),
      collectSearchDiagnostics(this.listeners.signal),
      this.runtime.request('index.status', statusOptions, decodeIndexStatus),
    ]);
    if (this.isDisposed || !this.application) return;
    const snapshot = {
      ...background,
      searchPages,
      environment: supportEnvironment(this.application, status),
    };
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = this.document.createElement('a');
    link.href = url;
    link.download = 'thunder-ja-search-diagnostics.json';
    try {
      this.document.body.append(link);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    } finally {
      link.remove();
    }
  }

  private setIndexButtons(): void {
    const status = this.status;
    this.pauseButton.disabled = this.isBusy || !status || status.isPaused;
    this.resumeButton.disabled = this.isBusy || !status?.isPaused;
    this.retryButton.disabled =
      this.isBusy ||
      !status ||
      (status.failedCount + status.unavailableCount + (status.retryWaitingCount ?? 0) === 0 &&
        !status.failedFolders?.length &&
        status.nextRetryAtMs == null);
  }

  private setStatus(status: IndexStatus): void {
    this.status = status;
    renderIndexStatus(this.statusElement, status);
    const coverage = requireElement(this.document, 'coverage-status', HTMLElement);
    const text =
      status.contentLevel === 'files' && status.fileCoverage
        ? formatFileCoverage(status.fileCoverage)
        : '';
    coverage.hidden = !text;
    coverage.textContent = text;
    this.setIndexButtons();
  }

  private scheduleStatusPoll(): void {
    if (this.isDisposed) return;
    this.pollingTimer = setTimeout(
      () => {
        runUiOperation(this.pollStatus(), (error) => {
          this.showError(error);
          this.scheduleStatusPoll();
        });
      },
      this.status?.isRunning ? 2000 : 10000,
    );
  }

  private async pollStatus(): Promise<void> {
    const previousStatus = this.status;
    const [status, permission] = await Promise.all([
      this.runtime.request('index.status', statusOptions, decodeIndexStatus),
      this.permissions.hasContacts(),
    ]);
    if (this.isDisposed) return;
    if (!this.isBusy) {
      this.hasContactsPermission = permission;
      if (!permission) this.contactsCheck.checked = false;
      this.contactsRefreshButton.disabled = !permission || !this.contactsCheck.checked;
      if (this.status === previousStatus) this.setStatus(status);
    }
    this.scheduleStatusPoll();
  }

  showError(error: unknown): void {
    if (!this.isDisposed) {
      this.showFeedback(
        error instanceof RuntimeFailure &&
          (error.code === 'scope_changed' || error.code === 'invalid_scope')
          ? message('scopeChanged')
          : errorMessage(error),
        'error',
      );
    }
  }

  dispose(): void {
    this.isDisposed = true;
    this.listeners.abort();
    clearTimeout(this.noticeTimer);
    if (this.pollingTimer !== null) clearTimeout(this.pollingTimer);
  }
}
