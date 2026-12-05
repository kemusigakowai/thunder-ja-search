import { RETRY_ALARM, restoreIndexSchedule } from '../services/index-recovery';
import { resumeIndexedDb } from '../storage/legacy-idb/idb-recovery';
import { readingsChannelName } from '../storage/wait-header-readings';
import { StorageSupervisor, type StorageFailure } from './storage-supervisor';
import { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import {
  attachSqlitePort,
  detachSqlitePort,
  sqliteReconnectChannel,
} from '../storage/sqlite/sqlite-client';
import { registerSearchCommands } from './search-commands';
import { IndexDatabase, requestValue, withWriteTransaction } from '../storage/index-database';
import { SqliteSearchReader } from '../storage/sqlite/sqlite-reader';
import { IndexMutationWriter } from '../storage/index-mutation-writer';
import { IndexCoordinator } from '../services/index-coordinator';
import { MessageResolver } from '../services/message-resolver';
import { ContactIndexer } from '../services/contact-indexer';
import { RuntimeRouter } from './runtime-router';

let resumeStorageMaintenance: (() => void) | undefined;
let storageConnection: StorageSupervisor | undefined;
const sqliteResumeAlarm = 'sqlite-resume-import';
let initialization: Promise<RuntimeRouter> | null = null;
if (typeof window !== 'undefined')
  window.addEventListener('message', (event) => {
    const incoming = event.ports[0];
    if (
      !incoming ||
      event.origin !== window.location.origin ||
      event.data?.type !== 'sqlite.connect'
    )
      return;
    void app()
      .then(() => storageConnection?.connect(incoming))
      .catch(() => incoming.close());
  });
async function initialize(): Promise<RuntimeRouter> {
  const db = await new IndexDatabase().open();
  const writer = new IndexMutationWriter(db);
  const reader = new SqliteSearchReader(db);
  const contacts = new ContactIndexer(writer);
  const coordinator = new IndexCoordinator(reader, writer);
  const router = new RuntimeRouter(
    reader,
    writer,
    coordinator,
    contacts,
    new MessageResolver(reader),
  );
  const fallback = async (code?: StorageFailure) => {
    detachSqlitePort();
    const previous = await requestValue(
      db.transaction('meta').objectStore('meta').get('sqliteIncompatible'),
    );
    const reason =
      previous === 'unsupported_sqlite_version' || previous === 'unknown_schema' ? previous : code;
    await resumeIndexedDb(db, reason);
    if (reason === 'unsupported_sqlite_version' || reason === 'unknown_schema') {
      writer.preferSqlite(); // No live write port; only the mirrored settings are readable.
      router.useReadOnlyStatus(new IndexedDbIndexReader(db));
      resumeStorageMaintenance = undefined;
      return true;
    }
    writer.useIndexedDb();
    return false;
  };
  storageConnection = new StorageSupervisor({
    create: () => new Worker(messenger.runtime.getURL('sqlite/storage.mjs'), { type: 'module' }),
    ready: (worker) => {
      const channel = new MessageChannel();
      worker.postMessage({ type: 'sqlite.connectWriter' }, [channel.port2]);
      attachSqlitePort(channel.port1);
    },
    lost: () => {
      detachSqlitePort(true);
      if (typeof BroadcastChannel !== 'undefined') {
        const updates = new BroadcastChannel(sqliteReconnectChannel);
        updates.postMessage('reconnect');
        updates.close();
      }
    },
    stopped: async (code) => {
      // Release blocked calls before waiting for an in-flight scan to wind down.
      detachSqlitePort();
      await coordinator.stop();
      await fallback(code);
    },
    checkpoint: () => {
      void Promise.resolve(messenger.alarms.create(sqliteResumeAlarm, { delayInMinutes: 1 })).catch(
        () => undefined,
      );
    },
  });
  const ready = await storageConnection.start();
  if (ready) {
    writer.preferSqlite();
    await withWriteTransaction(db, 'meta', (tx) => {
      tx.objectStore('meta').delete('sqliteIncompatible');
    });
  } else if (await fallback(storageConnection.initialFailure)) {
    return router;
  }
  await writer.finishV2Migration(true);
  let maintenance: Promise<void> | undefined;
  let readingMaintenance: Promise<void> | undefined;
  const updateReadings = () =>
    (readingMaintenance ??= writer.backfillHeaderReadings().finally(() => {
      readingMaintenance = undefined;
    }));
  if (typeof BroadcastChannel !== 'undefined') {
    const requests = new BroadcastChannel(readingsChannelName);
    requests.onmessage = ({ data }) => {
      if (typeof data?.request !== 'string') return;
      void updateReadings().then(
        () => requests.postMessage({ reply: data.request, ok: true }),
        () => requests.postMessage({ reply: data.request, ok: false }),
      );
    };
  }
  resumeStorageMaintenance = () => {
    void updateReadings().catch(() => undefined);
    maintenance ??= writer.finishV2Migration().catch(() => {
      maintenance = undefined;
    });
  };
  resumeStorageMaintenance();
  await writer.backfillFileCoverage();
  // 初期化は背景ページごとに一度。前の起動で中断した取得をすぐに再投入する。
  for (const job of await reader.readJobs())
    if (job.state === 'running') await writer.releaseBodyClaim(job);
  await writer.updateMeta({ isRunning: false });
  const settings = await router.settings();
  await writer.setIndexStrategy((await reader.readMeta()).indexStrategy);
  if (!settings.useContacts) await contacts.clear();
  await restoreIndexSchedule(reader, writer, false);
  coordinator.start();
  return router;
}
function app(): Promise<RuntimeRouter> {
  initialization ??= initialize().catch(() => {
    initialization = null;
    throw new Error('background_unavailable');
  });
  return initialization;
}
function reconcile(folderKeys?: readonly string[], hasMessageChanges = true): Promise<void> {
  return app()
    .then((router) => router.reconcile(folderKeys, hasMessageChanges))
    .catch(() => undefined);
}

function keysFromMessages(
  ...lists: readonly (
    | {
        readonly id?: string | null;
        readonly messages: readonly { readonly folder?: { readonly id: string } }[];
      }
    | undefined
  )[]
): readonly string[] | undefined {
  const keys = new Set<string>();
  for (const list of lists) {
    // 途中ページや所在不明のイベントは全体照合で補う。
    if (list === undefined || list.id) return undefined;
    for (const message of list.messages) {
      if (!message.folder?.id) return undefined;
      keys.add(message.folder.id);
    }
  }
  return keys.size === 0 ? undefined : [...keys];
}

// MV3のイベントは非同期初期化を待たず、トップレベルで登録する。
messenger.runtime.onMessage.addListener(async (input, sender) => {
  try {
    return await (await app()).handle(input, sender);
  } catch {
    return { ok: false, error: { code: 'background_unavailable' } };
  }
});
registerSearchCommands();
messenger.runtime.onStartup.addListener(() =>
  app()
    .then((router) => router.onStartup())
    .catch(() => undefined),
);
messenger.runtime.onInstalled.addListener(() => reconcile(undefined, false));
messenger.folders.onFolderInfoChanged?.addListener((folder, info) => {
  if (info.totalMessageCount !== undefined) void reconcile([folder.id]);
});
messenger.messages.onNewMailReceived.addListener(
  (folder, list) =>
    app()
      .then((router) => router.newMailReceived(folder.id, list.messages.slice(0, 64)))
      .catch(() => undefined),
  true, // Include selected special-use folders, such as Archives.
);
messenger.messages.onMoved.addListener((original, moved) =>
  reconcile(keysFromMessages(original, moved)),
);
messenger.messages.onCopied.addListener((original, copied) =>
  reconcile(keysFromMessages(original, copied)),
);
messenger.messages.onDeleted.addListener((messages) => reconcile(keysFromMessages(messages)));
messenger.messages.onUpdated.addListener((header) =>
  reconcile(header.folder?.id ? [header.folder.id] : undefined),
);
messenger.folders.onRenamed.addListener((original, next) => {
  void app()
    .then((router) => router.folderChanged(original, next))
    .catch(() => reconcile());
});
messenger.folders.onMoved.addListener((original, next) => {
  void app()
    .then((router) => router.folderChanged(original, next))
    .catch(() => reconcile());
});
messenger.folders.onDeleted.addListener((original) => {
  void app()
    .then((router) => router.folderChanged(original))
    .catch(() => reconcile());
});
messenger.permissions.onRemoved.addListener((permissions) => {
  if (!permissions.permissions?.includes('addressBooks')) return;
  contactEventsRegistered = false;
  void app()
    .then((router) => router.revokeContacts())
    .catch(() => undefined);
});
function refreshContacts(): void {
  void app()
    .then(async (router) => {
      if ((await router.settings()).useContacts) await router.contacts.refresh();
    })
    .catch(() => undefined);
}
let contactEventsRegistered = false;
function registerContactEvents(): void {
  const contacts = messenger.addressBooks?.contacts;
  if (!contacts || contactEventsRegistered) return;
  try {
    contacts.onCreated.addListener(refreshContacts);
    contacts.onUpdated.addListener(refreshContacts);
    contacts.onDeleted.addListener(refreshContacts);
    contactEventsRegistered = true;
  } catch {
    /* 任意権限の取得後に再登録する。 */
  }
}
registerContactEvents();
messenger.permissions.onAdded.addListener((permissions) => {
  if (permissions.permissions?.includes('addressBooks')) registerContactEvents();
});
messenger.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RETRY_ALARM) void reconcile(undefined, false);
  if (alarm.name === sqliteResumeAlarm) {
    void app().catch(() => undefined);
  }
  if (alarm.name === 'index-reconcile') {
    resumeStorageMaintenance?.();
    void reconcile(undefined, false);
    refreshContacts();
    registerContactEvents();
  }
});
void Promise.resolve(messenger.alarms.create('index-reconcile', { periodInMinutes: 5 })).catch(
  () => undefined,
);
