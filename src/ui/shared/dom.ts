import type { FileCoverage } from '../../domain/models';
import { RuntimeFailure } from './runtime-client';
import type { IndexStatus } from './view-models';

/** 画面の要素不足を起動時に検出する。 */
export function requireElement<T extends HTMLElement>(
  document: Document,
  id: string,
  constructor: { new (...arguments_: never[]): T },
): T {
  const element = document.getElementById(id);
  if (!(element instanceof constructor)) throw new Error('missing_ui_element');
  return element;
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const editor = target.closest('input, textarea, select, [contenteditable]');
  if (
    editor instanceof HTMLInputElement &&
    ['checkbox', 'radio', 'button', 'submit', 'reset'].includes(editor.type)
  )
    return false;
  return editor !== null && editor.getAttribute('contenteditable') !== 'false';
}

export function message(key: string, substitutions?: string | string[]): string {
  return messenger.i18n.getMessage(key, substitutions);
}

export function localizePage(document: Document): void {
  for (const element of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    const key = element.dataset.i18n;
    if (key) element.textContent = message(key, element.dataset.count);
  }
  for (const attribute of ['placeholder', 'aria-label', 'title']) {
    const source = 'data-i18n-' + attribute;
    for (const element of document.querySelectorAll('[' + source + ']')) {
      const key = element.getAttribute(source);
      if (key) element.setAttribute(attribute, message(key));
    }
  }
  // 訳文の $1 の位置に検索式の code 要素を置く。訳文は HTML として解釈しない。
  for (const element of document.querySelectorAll<HTMLElement>('[data-i18n-code]')) {
    const key = element.dataset.i18nCode;
    const code = element.querySelector('code');
    if (!key || !code) continue;
    const marker = '\uFFFC';
    const [before, after] = message(key, marker).split(marker);
    element.replaceChildren(before ?? '', code, after ?? '');
  }
}

/** 外部APIの例外本文にはメール内容が含まれうるため表示しない。 */
export function errorMessage(error: unknown): string {
  const code = error instanceof RuntimeFailure ? error.code : '';
  const key: Record<string, string> = {
    quota_exceeded: 'errorQuota',
    storage_quota: 'errorQuota',
    background_unavailable: 'errorBackground',
    invalid_response: 'errorResponse',
    permission_denied: 'errorPermission',
    contact_permission_missing: 'errorPermission',
    contact_parse_failed: 'errorContactFormat',
    contact_read_failed: 'errorContacts',
    invalid_query: 'errorQuery',
    invalid_date: 'errorQuery',
    query_too_long: 'errorQueryLength',
    too_many_terms: 'errorQueryTerms',
    stale_snapshot: 'searchStale',
    search_failed: 'errorSearch',
    reading_dictionary_unavailable: 'errorReadingDictionary',
    unknown_schema: 'errorSchema',
  };
  return message(key[code] ?? 'errorGeneric');
}

export function formatFileCoverage(counts: FileCoverage): string {
  return message('fileCoverage', number(counts.checked));
}

function describeRetrievalProblems(status: IndexStatus): string {
  const details: string[] = [];
  for (const [key, count] of [
    ['indexUnavailableCount', status.unavailableCount],
    ['indexEncryptedCount', status.encryptedCount],
    ['indexRetryWaitingCount', status.retryWaitingCount],
  ] as const) {
    if (count && count > 0) details.push(message(key, count.toLocaleString('ja-JP')));
  }
  const failure = status.failedCount ? message('indexFailedCount', number(status.failedCount)) : '';
  const counts = details.length ? details.join('、') + '。' : '';
  return [failure, counts].filter(Boolean).join(' ');
}

function number(value: number): string {
  return value.toLocaleString('ja-JP');
}

/** Sync state is global; field coverage and counts belong to the selected search scope. */
export function syncNotice(status: IndexStatus): { text: string; link: string } {
  if (status.isPaused)
    return status.pauseReason === 'error'
      ? { text: message('syncStoppedError'), link: message('syncReviewResume') }
      : { text: message('syncPausedUser'), link: message('syncReviewResume') };
  if (status.nextRetryAtMs != null) return { text: message('syncRetryScheduled'), link: '' };
  if (status.failedFolders?.length)
    return {
      text: message('syncPartialFolders', number(status.failedFolders.length)),
      link: message('syncReview'),
    };
  if (status.lastErrorCode)
    return { text: message('coverageUpdateFailed'), link: message('syncReview') };
  return { text: '', link: '' };
}

export function formatSearchCoverage(
  status: IndexStatus,
  needsBody: boolean,
  needsFiles: boolean,
): string {
  const lines: string[] = [];
  if (status.phase === 'fetching' && status.lastCheckedAtMs === null)
    lines.push(message('coverageInitialScan'));
  if (needsBody && status.contentLevel === 'headers') {
    lines.push(message('coverageBodyDisabled'));
  } else if (needsBody) {
    if (status.pendingCount)
      lines.push(message('coverageBodyPending', number(status.pendingCount)));
    const unavailable = status.failedCount + status.unavailableCount + status.encryptedCount;
    if (unavailable) lines.push(message('coverageBodyUnavailable', number(unavailable)));
  }
  if (needsFiles && status.contentLevel === 'body') lines.push(message('fileCoverageDisabled'));
  return lines.join(' ・ ');
}

export function renderIndexStatus(element: HTMLElement, status: IndexStatus): void {
  const total = number(status.documentCount);
  let summary: string;
  if (status.isPaused)
    summary = message(status.pauseReason === 'error' ? 'indexStoppedError' : 'indexPaused');
  else if (status.phase === 'indexing')
    summary = message('indexPhaseIndexing', [
      number(status.indexedDocumentCount ?? 0),
      number(status.indexDocumentTotal ?? 0),
    ]);
  else if (
    status.isRunning &&
    status.documentCount > 0 &&
    status.documentCount === status.readyCount
  )
    summary = message('indexCheckingNew', total);
  else if (status.isRunning)
    summary =
      status.contentLevel === 'headers' || !status.documentCount
        ? message('indexHeaderPhaseFetching', number(status.discoveredCount))
        : message('indexPhaseFetching', [total, number(status.readyCount)]);
  else if (!status.documentCount) summary = message('indexEmpty');
  else if (status.contentLevel !== 'headers' && status.pendingCount)
    summary = message('indexPreparing', [total, number(status.pendingCount)]);
  else summary = message('indexReady', total);
  const parts = [summary];
  if (!status.isRunning && !status.isPaused && status.lastCheckedAtMs !== null) {
    const timestamp = new Intl.DateTimeFormat('ja-JP', {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(status.lastCheckedAtMs);
    parts.push(message('indexLastChecked', timestamp));
  }
  if (status.nextRetryAtMs != null && !status.isPaused) parts.push(message('syncRetryScheduled'));
  if (status.failedFolders?.length) {
    const folders = status.failedFolders;
    const names = folders
      .slice(0, 3)
      .map((folder) =>
        folder.code === 'folder_missing'
          ? message('missingFolderLabel', folder.folderName)
          : folder.folderName,
      );
    if (folders.length > names.length)
      names.push(message('moreFailedFolders', number(folders.length - names.length)));
    parts.push(message('failedFolderNames', names.join('、')));
  } else if (status.lastErrorCode && !status.isPaused && status.nextRetryAtMs == null) {
    parts.push(message('coverageUpdateFailed'));
  }
  if (status.contentLevel !== 'headers') {
    parts.push(describeRetrievalProblems(status));
  }
  element.textContent = parts.filter(Boolean).join(' ');
}

/** イベントから開始するPromiseを捕捉し、機密を含まない通知に変換する。 */
export function runUiOperation(
  operation: Promise<unknown>,
  onError: (error: unknown) => void,
): void {
  operation.catch(onError);
}
