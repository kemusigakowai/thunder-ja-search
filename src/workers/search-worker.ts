import {
  attachSqlitePort,
  detachSqlitePort,
  reconnectSqlitePort,
  sqliteReconnectChannel,
} from '../storage/sqlite/sqlite-client';
import { IndexDatabase } from '../storage/index-database.js';
import { SqliteSearchReader } from '../storage/sqlite/sqlite-reader.js';
import { SearchWorkerHost } from './search-worker-host.js';

const database = new IndexDatabase();
let hostPromise: Promise<SearchWorkerHost> | null = null;

async function createHost(): Promise<SearchWorkerHost> {
  const connection = await database.openReader();
  const host = new SearchWorkerHost(new SqliteSearchReader(connection), (reply) =>
    self.postMessage(reply),
  );
  connection.addEventListener('versionchange', () => {
    host.dispose();
    hostPromise = null;
  });
  return host;
}

async function handleInput(input: unknown): Promise<void> {
  hostPromise ??= createHost();
  const host = await hostPromise;
  await host.handle(input);
}

if (typeof BroadcastChannel !== 'undefined') {
  const updates = new BroadcastChannel(sqliteReconnectChannel);
  updates.onmessage = ({ data }) => {
    if (data === 'reconnect') {
      detachSqlitePort();
      self.postMessage({ type: 'sqlite.reconnect' });
    }
  };
}
reconnectSqlitePort(() => self.postMessage({ type: 'sqlite.reconnect' }));
self.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (
    event.ports[0] &&
    typeof event.data === 'object' &&
    event.data !== null &&
    'type' in event.data &&
    event.data.type === 'sqlite.connect'
  ) {
    attachSqlitePort(event.ports[0]);
    return;
  }
  handleInput(event.data).catch(() => {
    hostPromise = null;
    const input: unknown = event.data;
    const requestId =
      typeof input === 'object' &&
      input !== null &&
      'requestId' in input &&
      typeof input.requestId === 'string'
        ? input.requestId
        : '';
    self.postMessage({
      version: 1,
      type: 'search.failed',
      requestId,
      payload: { code: 'database_unavailable' },
    });
  });
});
