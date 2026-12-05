import type { IndexStatus } from '../shared/view-models';

interface ApplicationInfo {
  extensionVersion: string;
  browser?: string;
  os?: string;
}

export async function readApplicationInfo(extensionVersion: string): Promise<ApplicationInfo> {
  const [browser, platform] = await Promise.allSettled([
    Promise.resolve().then(() => messenger.runtime.getBrowserInfo?.()),
    Promise.resolve().then(() => messenger.runtime.getPlatformInfo?.()),
  ]);
  return {
    extensionVersion,
    ...(browser.status === 'fulfilled' && browser.value
      ? { browser: browser.value.name + ' ' + browser.value.version }
      : {}),
    ...(platform.status === 'fulfilled' && platform.value ? { os: platform.value.os } : {}),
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
    docs: status.documentCount,
    pending: status.pendingCount,
    failed: status.failedCount,
    lastErrorCode: !code ? 'none' : shareableCodes.has(code) ? code : 'unknown',
  };
}

export function formatEnvironment(info: ReturnType<typeof supportEnvironment>): string {
  return [
    'Thunder JA Search ' + info.extensionVersion,
    info.browser,
    info.os,
    info.storageBackend && 'storage: ' + info.storageBackend,
    'docs: ' + info.docs,
    'pending: ' + info.pending,
    'failed: ' + info.failed,
    'error: ' + info.lastErrorCode,
  ]
    .filter(Boolean)
    .join(' / ');
}
