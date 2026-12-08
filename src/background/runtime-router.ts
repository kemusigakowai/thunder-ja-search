import {
  RETRY_ALARM,
  restoreIndexSchedule,
  scheduleIndexFailure,
} from '../services/index-recovery';
import { cleanAlias } from '../search/custom-alias';
import { isPageSize, isSearchMode, isContentLevel } from '../domain/models';
import { performanceRecorder } from '../diagnostics/performance-recorder';
import type { AppSettings } from '../domain/models';
import { decodeRuntimeRequest, isObject } from '../protocols/runtime-request';
import type { ContactIndexer } from '../services/contact-indexer';
import type { IndexCoordinator } from '../services/index-coordinator';
import type { MessageResolver } from '../services/message-resolver';
import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import type { IndexMutationWriter } from '../storage/index-mutation-writer';
import type { ApiFolder, ApiHeader, ExtensionSender } from '../thunderbird/api-types';
import { ThunderbirdGateway } from '../thunderbird/thunderbird-gateway';

export class RuntimeRouter {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly gateway = new ThunderbirdGateway();
  constructor(
    private reader: IndexedDbIndexReader,
    private readonly writer: IndexMutationWriter,
    readonly coordinator: IndexCoordinator,
    readonly contacts: ContactIndexer,
    private readonly resolver: MessageResolver,
  ) {}

  private schemaBlocked = false;
  useReadOnlyStatus(reader: IndexedDbIndexReader) {
    this.reader = reader;
    this.schemaBlocked = true;
  }

  async handle(input: unknown, sender: ExtensionSender): Promise<unknown> {
    const validPages = [
      messenger.runtime.getURL('search.html'),
      messenger.runtime.getURL('options.html'),
    ];
    if (
      sender.id !== messenger.runtime.id ||
      !sender.url ||
      !validPages.includes(sender.url.split('#')[0] ?? '')
    )
      return { ok: false, error: { code: 'invalid_sender' } };
    const searchPage = sender.url.split('#')[0] === validPages[0];
    const enqueuedAt = performance.now();
    // Native mail windows can close before Thunderbird acknowledges the display.
    // Serialize scope and identity checks, but release the queue once display starts.
    let releaseDisplay: (() => void) | undefined;
    const displayStarted =
      isObject(input) && input.type === 'message.open'
        ? new Promise<void>((resolve) => {
            releaseDisplay = resolve;
          })
        : undefined;
    const operation = this.tail.then(() => {
      performanceRecorder.record('runtime.queue', performance.now() - enqueuedAt);
      return this.dispatch(input, searchPage, releaseDisplay);
    });
    this.tail = (displayStarted ? Promise.race([operation, displayStarted]) : operation).catch(
      () => undefined,
    );
    try {
      return { ok: true, value: await operation };
    } catch (error) {
      const allowed = [
        'invalid_request',
        'invalid_sender',
        'contact_permission_missing',
        'invalid_scope',
        'scope_changed',
      ];
      const code =
        error instanceof Error && allowed.includes(error.message)
          ? error.message
          : 'operation_failed';
      return { ok: false, error: { code } };
    }
  }

  revokeContacts(): Promise<void> {
    // Invalidate any in-flight address-book refresh immediately. Only the preference
    // read-modify-write needs to wait for earlier settings changes.
    const saved = this.tail.then(async () => {
      const { settings } = await messenger.storage.local.get('settings');
      if (isObject(settings) && settings.useContacts === true) {
        await messenger.storage.local.set({ settings: { ...settings, useContacts: false } });
      }
    });
    this.tail = saved.catch(() => undefined);
    return Promise.all([this.contacts.clear(), saved]).then(() => undefined);
  }

  folderChanged(original: ApiFolder, next?: ApiFolder): Promise<void> {
    if (this.schemaBlocked) return Promise.resolve();
    this.coordinator.noteFolderChange();
    const operation = this.tail.then(async () => {
      try {
        await this.coordinator.migrateFolder(original, next);
      } catch (error) {
        await scheduleIndexFailure(this.reader, this.writer, error);
        throw new Error('operation_failed');
      }
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  async onStartup(): Promise<void> {
    if (this.schemaBlocked) return;
    await restoreIndexSchedule(this.reader, this.writer, true);
    return this.reconcile(undefined, false);
  }

  newMailReceived(folderKey: string, headers: readonly ApiHeader[]): Promise<void> {
    if (this.schemaBlocked) return Promise.resolve();
    const operation = this.tail.then(async () => {
      const scope = await this.reader.readScope();
      if (scope.some((folder) => folder.folderKey === folderKey && folder.isSelected))
        this.coordinator.start([folderKey], true, true, headers);
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  reconcile(folderKeys?: readonly string[], hasMessageChanges = true): Promise<void> {
    if (this.schemaBlocked) return Promise.resolve();
    if (hasMessageChanges) this.coordinator.noteFolderChange();
    const operation = this.tail.then(() => this.coordinator.start(folderKeys, hasMessageChanges));
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  async settings(): Promise<AppSettings> {
    const value = (await messenger.storage.local.get('settings')).settings;
    if (isObject(value) && isSearchMode(value.mode) && typeof value.useContacts === 'boolean') {
      return {
        indexStrategy: 'ngram',
        mode: value.mode,
        defaultExcludeQuotes: value.defaultExcludeQuotes === true,
        defaultExcludeSignatures: value.defaultExcludeSignatures === true,
        defaultUseRomaji: value.defaultUseRomaji === true,
        pageSize: isPageSize(value.pageSize) ? value.pageSize : 50,
        useContacts:
          !this.schemaBlocked &&
          value.useContacts &&
          (await messenger.permissions.contains({ permissions: ['addressBooks'] })),
      };
    }
    return { mode: 'normalized', useContacts: false, indexStrategy: 'ngram', pageSize: 50 };
  }

  private async folders() {
    const selected = new Set(
      (await this.reader.readScope())
        .filter((folder) => folder.isSelected)
        .map((folder) => folder.folderKey),
    );
    const folders = await this.gateway.folders(selected);
    if (!this.schemaBlocked) await this.writer.refreshFolderLabels(folders);
    return folders;
  }

  private async dispatch(
    input: unknown,
    searchPage: boolean,
    displayStarted?: () => void,
  ): Promise<unknown> {
    const request = decodeRuntimeRequest(input);
    const payload = request.payload;
    if (
      searchPage &&
      request.type !== 'app.initialize' &&
      request.type !== 'message.open' &&
      !(request.type === 'aliases.change' && payload.kind === 'address' && payload.remove === false)
    )
      throw new Error('invalid_sender');
    if (
      payload.includeFileCoverage !== undefined &&
      typeof payload.includeFileCoverage !== 'boolean'
    )
      throw new Error('invalid_request');
    if (payload.refreshFolders !== undefined && typeof payload.refreshFolders !== 'boolean')
      throw new Error('invalid_request');
    if (
      this.schemaBlocked &&
      ![
        'index.status',
        'app.initialize',
        'scope.list',
        'diagnostics.read',
        'attachments.coverage',
        'aliases.list',
        'contacts.clear',
      ].includes(request.type)
    )
      throw new Error('storage_schema_unavailable');
    const status = async () => {
      const result = await this.reader.status([], payload.includeFileCoverage === true);
      // The read-only fallback mirrors status; the quarantined index is still SQLite.
      return this.schemaBlocked ? { ...result, storageBackend: 'sqlite' as const } : result;
    };
    switch (request.type) {
      case 'aliases.list':
        return this.reader.readAliases();
      case 'aliases.change': {
        if (
          typeof payload.kind !== 'string' ||
          typeof payload.target !== 'string' ||
          typeof payload.reading !== 'string' ||
          typeof payload.remove !== 'boolean'
        )
          throw new Error('invalid_request');
        await this.writer.changeAlias(
          cleanAlias(payload.kind, payload.target, payload.reading),
          payload.remove,
        );
        const aliases = await this.reader.readAliases();
        return aliases;
      }
      case 'app.initialize':
        return {
          settings: await this.settings(),
          scope:
            payload.refreshFolders === false ? await this.reader.readScope() : await this.folders(),
          status: await status(),
        };
      case 'attachments.coverage': {
        const selected = new Set(
          (await this.reader.readScope()).filter((f) => f.isSelected).map((f) => f.folderKey),
        );
        return this.reader.fileCoverage(selected);
      }
      case 'scope.list':
        return this.folders();
      case 'scope.replace': {
        if (
          !Array.isArray(payload.folderKeys) ||
          !payload.folderKeys.every((key: unknown) => typeof key === 'string') ||
          payload.folderKeys.length > 10000
        )
          throw new Error('invalid_request');
        const keys = new Set<string>(payload.folderKeys as string[]);
        const folders = await this.gateway.folders(keys);
        if (payload.expectedFolderKeys !== undefined) {
          const expected = payload.expectedFolderKeys;
          if (
            !Array.isArray(expected) ||
            expected.length > 10000 ||
            !expected.every((key: unknown) => typeof key === 'string')
          )
            throw new Error('invalid_request');
          const available = new Set(folders.map((folder) => folder.folderKey));
          const current = (await this.reader.readScope()).filter(
            (folder) => folder.isSelected && available.has(folder.folderKey),
          );
          const previous = new Set(expected);
          if (
            current.length !== previous.size ||
            current.some((folder) => !previous.has(folder.folderKey))
          )
            throw new Error('scope_changed');
        }
        if (folders.filter((folder) => folder.isSelected).length !== keys.size)
          throw new Error('invalid_scope');
        const level = payload.contentLevel;
        if (level !== undefined && !isContentLevel(level)) throw new Error('invalid_request');
        if (
          payload.expectedContentLevel !== undefined &&
          payload.expectedContentLevel !== (await this.reader.status()).contentLevel
        )
          throw new Error('scope_changed');
        if (level === undefined) await this.coordinator.replaceScope(folders);
        else await this.coordinator.replaceScope(folders, level);
        this.broadcastInvalidation('scope');
        return status();
      }
      case 'diagnostics.read':
        return performanceRecorder.snapshot();
      case 'diagnostics.clear':
        performanceRecorder.clear();
        return performanceRecorder.snapshot();
      case 'index.retry':
        await this.coordinator.stop();
        await this.writer.resetBodyRetries();
        await this.writer.setPaused(false);
        await messenger.alarms?.clear?.(RETRY_ALARM);
        this.coordinator.start();
        return status();
      case 'index.status':
        return status();
      case 'index.pause':
        await this.coordinator.stop();
        await this.writer.setPaused(true);
        await messenger.alarms?.clear?.(RETRY_ALARM);
        return status();
      case 'index.resume':
        await this.writer.setPaused(false);
        await messenger.alarms?.clear?.(RETRY_ALARM);
        this.coordinator.start();
        return status();
      case 'index.rebuild':
        await this.coordinator.stop();
        await this.writer.beginPostingsRebuild();
        await this.writer.setPaused(false);
        await messenger.alarms?.clear?.(RETRY_ALARM);
        this.coordinator.start([]);
        return status();
      case 'index.clear':
        await this.coordinator.stop();
        await this.writer.setPaused(true);
        await messenger.alarms?.clear?.(RETRY_ALARM);
        await this.writer.clear();
        this.broadcastInvalidation('clear');
        return status();
      case 'contacts.refresh':
        return this.contacts.refresh();
      case 'contacts.clear':
        return this.contacts.clear();
      case 'settings.update': {
        if (
          ![
            'mode',
            'pageSize',
            'indexStrategy',
            'useContacts',
            'defaultExcludeQuotes',
            'defaultExcludeSignatures',
            'defaultUseRomaji',
          ].some((key) => payload[key] !== undefined) ||
          (payload.mode !== undefined && !isSearchMode(payload.mode)) ||
          (payload.defaultExcludeQuotes !== undefined &&
            typeof payload.defaultExcludeQuotes !== 'boolean') ||
          (payload.defaultExcludeSignatures !== undefined &&
            typeof payload.defaultExcludeSignatures !== 'boolean') ||
          (payload.defaultUseRomaji !== undefined &&
            typeof payload.defaultUseRomaji !== 'boolean') ||
          (payload.pageSize !== undefined && !isPageSize(payload.pageSize)) ||
          (payload.useContacts !== undefined && typeof payload.useContacts !== 'boolean') ||
          (payload.indexStrategy !== undefined &&
            payload.indexStrategy !== 'text' &&
            payload.indexStrategy !== 'ngram')
        )
          throw new Error('invalid_request');
        const previous = await this.settings();
        const settings: AppSettings = {
          indexStrategy: 'ngram',
          mode: payload.mode ?? previous.mode,
          pageSize: payload.pageSize ?? previous.pageSize,
          defaultExcludeQuotes:
            payload.defaultExcludeQuotes ?? previous.defaultExcludeQuotes ?? false,
          defaultExcludeSignatures:
            payload.defaultExcludeSignatures ?? previous.defaultExcludeSignatures ?? false,
          defaultUseRomaji: payload.defaultUseRomaji ?? previous.defaultUseRomaji ?? false,
          useContacts:
            payload.useContacts === undefined
              ? previous.useContacts
              : payload.useContacts &&
                (await messenger.permissions.contains({ permissions: ['addressBooks'] })),
        };
        await messenger.storage.local.set({ settings });
        if (payload.useContacts !== undefined && !settings.useContacts) await this.contacts.clear();
        return settings;
      }
      case 'message.open': {
        if (
          typeof payload.docId !== 'string' ||
          (payload.selectionToken !== undefined && typeof payload.selectionToken !== 'string')
        )
          throw new Error('invalid_request');
        return this.resolver.open(
          payload.docId,
          payload.selectionToken as string | undefined,
          displayStarted,
        );
      }
      default:
        throw new Error('invalid_request');
    }
  }

  private broadcastInvalidation(reason: 'clear' | 'scope'): void {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      const channel = new BroadcastChannel('thunder-ja-search.index-invalidation');
      channel.postMessage(reason);
      channel.close();
    } catch {
      // Ignore if BroadcastChannel is unavailable in the current environment.
    }
  }
}
