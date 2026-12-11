import type { IndexStatus } from '../shared/view-models';

interface ApplicationInfo {
  extensionVersion: string;
  browser?: string;
  os?: string;
}

const MAX_INFO_LENGTH = 120;

function cleanInfoText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, MAX_INFO_LENGTH)
    .trim();
  return cleaned || undefined;
}

export async function readApplicationInfo(extensionVersion: string): Promise<ApplicationInfo> {
  const [browser, platform] = await Promise.allSettled([
    Promise.resolve().then(() => messenger.runtime.getBrowserInfo?.()),
    Promise.resolve().then(() => messenger.runtime.getPlatformInfo?.()),
  ]);
  const browserText =
    browser.status === 'fulfilled' && browser.value
      ? cleanInfoText(
          [cleanInfoText(browser.value.name), cleanInfoText(browser.value.version)]
            .filter(Boolean)
            .join(' '),
        )
      : undefined;
  const osText =
    platform.status === 'fulfilled' && platform.value
      ? cleanInfoText(platform.value.os)
      : undefined;
  return {
    extensionVersion,
    ...(browserText ? { browser: browserText } : {}),
    ...(osText ? { os: osText } : {}),
  };
}

// Stored metadata from older versions may contain arbitrary error messages.
const shareableCodes = new Set([
  'index_update_failed',
  'quota_exceeded',
  'unknown_schema',
  'unsupported_sqlite_version',
  'folder_scan_failed',
]);

export function supportEnvironment(application: ApplicationInfo, status: IndexStatus) {
  const code = status.lastErrorCode;
  return {
    ...application,
    ...(status.storageBackend ? { storageBackend: status.storageBackend } : {}),
    ...(status.contentLevel ? { contentLevel: status.contentLevel } : {}),
    ...(status.fileCoverage
      ? {
          fileCoverage: {
            checked: status.fileCoverage.checked,
            pending: status.fileCoverage.pending,
            partial: status.fileCoverage.partial,
          },
        }
      : {}),
    docs: status.documentCount,
    ready: status.readyCount,
    pending: status.pendingCount,
    failed: status.failedCount,
    encrypted: status.encryptedCount,
    unavailable: status.unavailableCount,
    recheckFailed: status.recheckFailedCount ?? 0,
    retryWaiting: status.retryWaitingCount ?? 0,
    phase: status.phase ?? 'idle',
    isRunning: status.isRunning,
    isPaused: status.isPaused,
    pauseReason: status.isPaused ? (status.pauseReason ?? 'user') : null,
    consecutiveErrors: status.consecutiveErrors ?? 0,
    failedFolderCount: status.failedFolders?.length ?? 0,
    pendingClearBackends: [...(status.pendingClearBackends ?? [])],
    lastErrorCode: !code ? 'none' : shareableCodes.has(code) ? code : 'unknown',
  };
}

export function formatEnvironment(info: ReturnType<typeof supportEnvironment>): string {
  return [
    'Thunder JA Search ' + info.extensionVersion,
    info.browser,
    info.os,
    info.storageBackend && 'storage: ' + info.storageBackend,
    info.contentLevel && 'level: ' + info.contentLevel,
    'docs: ' + info.docs,
    'pending: ' + info.pending,
    'failed: ' + info.failed,
    'error: ' + info.lastErrorCode,
  ]
    .filter(Boolean)
    .join(' / ');
}
