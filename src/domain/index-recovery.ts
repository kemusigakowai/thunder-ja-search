export const RETRY_ALARM = 'index-retry-backoff';
export const clearedIndexErrors = {
  pauseReason: null,
  consecutiveErrors: 0,
  nextRetryAtMs: null,
  failedFolders: [],
  lastErrorCode: null,
} as const;

/** Whitelist error codes before persisting or sending them to another extension context. */
export function fatalIndexError(error: unknown): string | null {
  const code = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (code === 'unknown_schema' || code === 'unsupported_sqlite_version') return code;
  if (
    ['quota_exceeded', 'storage_quota', 'storage_quota_exceeded'].includes(code) ||
    (error instanceof Error && error.name === 'QuotaExceededError') ||
    (typeof error === 'object' &&
      error !== null &&
      'resultCode' in error &&
      error.resultCode === 13)
  )
    return 'quota_exceeded';
  return null;
}
