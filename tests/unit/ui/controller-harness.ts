import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { localized } from './localized';
import { OptionsPageController } from '../../../src/ui/options/options-page-controller';
import { SearchPageController } from '../../../src/ui/search/search-page-controller';
import { PermissionsClient } from '../../../src/ui/shared/permissions-client';
import { RuntimeClient } from '../../../src/ui/shared/runtime-client';
import { isObject } from '../../../src/ui/shared/view-models';
import type { FolderChoice, IndexStatus } from '../../../src/ui/shared/view-models';

export const searchHtml = readFileSync('public/search.html', 'utf8');
export const optionsHtml = readFileSync('public/options.html', 'utf8');

export const controllers: { dispose(): void }[] = [];
export const status: IndexStatus = {
  documentCount: 2,
  readyCount: 2,
  pendingCount: 0,
  failedCount: 0,
  unavailableCount: 0,
  encryptedCount: 0,
  discoveredCount: 2,
  isRunning: false,
  isPaused: false,
  lastCheckedAtMs: null,
  lastErrorCode: null,
};

export function element<T extends HTMLElement>(id: string, constructor: { new (): T }): T {
  const result = document.getElementById(id);
  if (!(result instanceof constructor)) throw new Error('missing_test_element');
  return result;
}

export function editCondition(key: string, value: string): void {
  const panel = element('condition-builder', HTMLDetailsElement);
  panel.open = true;
  panel.dispatchEvent(new Event('toggle'));
  const field = panel.querySelector<HTMLInputElement | HTMLSelectElement>(
    '[data-condition="' + key + '"]',
  );
  if (!field) throw new Error('missing_test_condition');
  if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = true;
  else field.value = value;
}

/** 人工の応答だけを返す。メール本文や利用者のプロファイルへ接続しない。 */
export function stubApi(initialIndexStrategy: 'text' | 'ngram' = 'text', indexStatus = status) {
  let hasPermission = false;
  let settings = { mode: 'normalized', indexStrategy: initialIndexStrategy, useContacts: false };
  let folders: readonly FolderChoice[] = [
    {
      folderKey: 'test-folder',
      accountName: '人工アカウント',
      name: '受信トレイ / 重要案件 / 人工フォルダー',
      path: '/%E9%87%8D',
      isSelected: true,
    },
  ];
  const requests: Record<string, unknown>[] = [];
  const sendMessage = vi.fn(async (message: unknown) => {
    if (!isObject(message)) throw new Error('invalid_fixture_request');
    requests.push(message);
    let value: unknown;
    switch (message.type) {
      case 'app.initialize':
        value = {
          settings,
          scope: folders,
          status: indexStatus,
        };
        break;
      case 'index.status':
      case 'scope.replace':
        value = indexStatus;
        break;
      case 'scope.list':
        value = folders;
        break;
      case 'contacts.refresh':
        value = { contactCount: 1 };
        break;
      case 'contacts.clear':
        value = { contactCount: 0 };
        break;
      case 'diagnostics.read':
      case 'diagnostics.clear':
        value = { version: 1, stages: {} };
        break;
      case 'settings.update': {
        const payload = message.payload;
        if (!isObject(payload)) throw new Error('invalid_fixture_settings');
        settings = { ...settings, ...payload };
        value = settings;
        break;
      }
      default:
        throw new Error('unexpected_fixture_request');
    }
    return { ok: true, value };
  });
  const request = vi.fn(async () => {
    hasPermission = true;
    return true;
  });
  const remove = vi.fn(async () => {
    hasPermission = false;
    return true;
  });
  const contains = vi.fn(async () => hasPermission);
  vi.stubGlobal('messenger', {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: '12.34.5' }),
      getURL: (path: string) => `moz-extension://artificial/${path}`,
    },
    permissions: { request, remove, contains },
    i18n: { getMessage: localized },
  });
  return {
    requests,
    request,
    remove,
    contains,
    setContactsEnabled: (enabled: boolean) => {
      settings.useContacts = enabled;
    },
    setIndexStatus: (value: IndexStatus) => {
      indexStatus = value;
    },
    setFolders: (value: readonly FolderChoice[]) => {
      folders = value;
    },
  };
}

export class FakeWorker extends EventTarget implements Worker {
  onmessage: Worker['onmessage'] = null;
  onmessageerror: Worker['onmessageerror'] = null;
  onerror: Worker['onerror'] = null;
  readonly messages: Record<string, unknown>[] = [];
  isTerminated = false;

  postMessage(message: unknown): void {
    if (!isObject(message)) throw new Error('invalid_worker_fixture');
    this.messages.push(message);
  }

  terminate(): void {
    this.isTerminated = true;
  }

  respond(requestId: string, payload: unknown): void {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: { version: 1, type: 'search.page', requestId, payload },
      }),
    );
  }

  starts(): Record<string, unknown>[] {
    return this.messages.filter((message) => message.type === 'search.start');
  }

  currentRequestId(): string {
    const requestId = this.starts().at(-1)?.requestId;
    if (typeof requestId !== 'string') throw new Error('missing_worker_request');
    return requestId;
  }
}

export function page(
  docId = 'artificial-1',
  nextCursor: string | null = null,
  indexStatus = status,
) {
  return {
    hits: [
      {
        docId,
        subject: '<img src="https://invalid.example/x">人工件名',
        sentAtMs: null,
        fromText: '人工差出人',
        folderName: '受信トレイ / 重要案件 / 人工フォルダー',
        snippet: '人工的な本文抜粋',
      },
    ],
    total: 2,
    cursor: nextCursor ?? 'current-page',
    pageIndex: 0,
    nextCursor,
    status: indexStatus,
  };
}

export async function mountSearch(startSearch = true, indexStatus = status) {
  vi.useFakeTimers();
  document.documentElement.innerHTML = searchHtml;
  const api = stubApi('text', indexStatus);
  const worker = new FakeWorker();
  const controller = new SearchPageController(document, new RuntimeClient(), () => worker);
  controllers.push(controller);
  await controller.mount();
  if (startSearch) {
    element('query', HTMLInputElement).value = '人工';
    element('search-button', HTMLButtonElement).click();
  }
  return { worker, controller, api };
}

export async function mountOptions(
  initialIndexStrategy: 'text' | 'ngram' = 'text',
  indexStatus = status,
  initialFolders?: readonly FolderChoice[],
) {
  vi.useFakeTimers();
  document.documentElement.innerHTML = optionsHtml;
  const api = stubApi(initialIndexStrategy, indexStatus);
  if (initialFolders) api.setFolders(initialFolders);
  const controller = new OptionsPageController(
    document,
    new RuntimeClient(),
    new PermissionsClient(),
  );
  controllers.push(controller);
  await controller.mount();
  return { api, controller };
}

export function cleanupControllers(): void {
  for (const controller of controllers.splice(0)) controller.dispose();
  window.sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
}
