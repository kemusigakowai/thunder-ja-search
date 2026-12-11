import type { PrimaryCommand } from './sqlite-primary-command';
import type { PrimaryReadRequest } from './sqlite-read-operations';
import type { SqliteSelection } from './sqlite-index';
import type { SqliteWireRow } from './sqlite-payload';
import type { FolderCounts } from '../folder-counts';
export interface SqliteAlias {
  kind: string;
  target: string;
  reading: string;
}
export type SqliteRequest =
  | PrimaryReadRequest
  | { op: 'primaryWrite'; command: PrimaryCommand }
  | { op: 'select'; revision: number; selection: SqliteSelection }
  | { op: 'fetch'; epoch: number; seq: number; ids: readonly number[]; headerOnly?: boolean }
  | { op: 'counts'; revision: number };
export interface SqliteMatches {
  epoch: number;
  seq: number;
  ids: number[];
  bodyIds?: number[];
}
type Result = { counts: FolderCounts[] } | SqliteMatches | SqliteWireRow[] | boolean | null;
let port: MessagePort | undefined;
let reconnect: (() => void) | undefined;
let connectionAttempt: Promise<MessagePort | null> | undefined;
let completeConnection: ((value: MessagePort | null) => void) | undefined;
let consecutiveFailures = 0;
let retryAt = 0;
const pending = new Map<
  string,
  { finish: (value: unknown) => void; fail: (code: string) => void; ack: () => void }
>();

function receive({
  data,
}: MessageEvent<{ reply?: string; ack?: string; value?: unknown; error?: string }>) {
  if (data.ack) pending.get(data.ack)?.ack();
  if (data.reply) {
    const waiter = pending.get(data.reply);
    if (data.error) waiter?.fail(data.error);
    else waiter?.finish(data.value);
  }
}
export const sqliteReconnectChannel = 'thunder-ja-search-sqlite-reconnect';
let resumeConnection: (() => void) | undefined;
let restarting: Promise<void> | undefined;
export function detachSqlitePort(restartingWriter = false) {
  port?.close();
  port = undefined;
  for (const waiter of pending.values()) waiter.fail('sqlite_connection_lost');
  completeConnection?.(null);
  resumeConnection?.();
  resumeConnection = undefined;
  restarting = restartingWriter
    ? new Promise((resolve) => {
        resumeConnection = resolve;
      })
    : undefined;
}
export function attachSqlitePort(connection: MessagePort) {
  if (port && port !== connection) {
    port.close();
    for (const waiter of pending.values()) waiter.fail('sqlite_connection_lost');
  }
  resumeConnection?.();
  restarting = undefined;
  resumeConnection = undefined;
  port = connection;
  port.onmessage = receive;
  port.start();
  completeConnection?.(port);
  consecutiveFailures = 0;
  retryAt = 0;
}
export function reconnectSqlitePort(request: () => void) {
  reconnect = request;
}
function requestNewPort(): Promise<MessagePort | null> {
  if (!reconnect) return Promise.resolve(null);
  if (!connectionAttempt) {
    connectionAttempt = new Promise((resolve) => {
      const finish = (value: MessagePort | null) => {
        clearTimeout(timer);
        completeConnection = undefined;
        connectionAttempt = undefined;
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 3000);
      completeConnection = finish;
      reconnect?.();
    });
  }
  return connectionAttempt;
}
/** Mutations are never replayed on a lost acknowledgment. */
export async function callSqlite<T>(request: SqliteRequest): Promise<T | null> {
  if (restarting) await restarting;
  if (Date.now() < retryAt && (request.op === 'select' || request.op === 'counts')) return null;
  if (!port && reconnect && !(await requestNewPort())) return null;
  if (!port) return null;
  const result = await sendRequest<T>(port, request);
  if (result !== timeoutResult) return result;
  if (reconnect && request.op !== 'primaryWrite') {
    const next = await requestNewPort();
    if (next) {
      const retry = await sendRequest<T>(next, request);
      if (retry !== timeoutResult) return retry;
    }
  }
  return null;
}
const timeoutResult = Symbol('unanswered');
function sendRequest<T>(
  transport: MessagePort,
  request: SqliteRequest,
): Promise<T | null | typeof timeoutResult> {
  transport.onmessage = receive;
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (value: unknown) => {
      clearTimeout(timer);
      pending.delete(id);
      consecutiveFailures = 0;
      resolve(value as T | null);
    };
    const fail = (code: string) => {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error(code));
    };
    const timeout = () => {
      pending.delete(id);
      if (++consecutiveFailures >= 2) retryAt = Date.now() + 1000;
      if (request.op === 'primaryWrite') reject(new Error('sqlite_write_unconfirmed'));
      else resolve(timeoutResult);
    };
    let timer = setTimeout(timeout, request.op === 'primaryWrite' ? 30000 : 3000);
    const ack = () => {
      clearTimeout(timer);
      timer = setTimeout(timeout, request.op === 'primaryWrite' ? 120000 : 30000);
    };
    pending.set(id, { finish, fail, ack });
    transport.postMessage({ id, request });
  });
}

const rpc = (request: SqliteRequest) => callSqlite<Result>(request);
export async function selectSqlite(revision: number, selection: SqliteSelection) {
  const value = await rpc({ op: 'select', revision, selection });
  return value && typeof value === 'object' && 'ids' in value ? value : null;
}
export async function fetchSqliteRecords(
  epoch: number,
  seq: number,
  ids: readonly number[],
  headerOnly = false,
) {
  const value = await rpc({ op: 'fetch', epoch, seq, ids, ...(headerOnly ? { headerOnly } : {}) });
  return Array.isArray(value) ? value : null;
}
export async function sqliteCounts(revision: number) {
  const value = await rpc({ op: 'counts', revision });
  return value && typeof value === 'object' && 'counts' in value ? value.counts : null;
}
