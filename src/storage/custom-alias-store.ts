import { type CustomAlias, cleanAlias } from '../search/custom-alias';
import { requestValue, readIndexMeta, withWriteTransaction } from './index-database';

const key = 'customAliases';
export const aliasChannelName = 'thunder-ja-search.custom-aliases';
export async function listCustomAliases(db: IDBDatabase): Promise<CustomAlias[]> {
  return (await requestValue(db.transaction('meta').objectStore('meta').get(key))) ?? [];
}

export async function changeCustomAlias(
  db: IDBDatabase,
  input: CustomAlias,
  remove = false,
): Promise<void> {
  const alias = cleanAlias(input.kind, input.target, input.reading);
  await withWriteTransaction(db, 'meta', async (tx) => {
    const store = tx.objectStore('meta');
    const [rows, meta] = await Promise.all([
      requestValue<CustomAlias[] | undefined>(store.get(key)),
      readIndexMeta(tx),
    ]);
    const entries = rows ?? [];
    const matches = (row: CustomAlias) =>
      row.kind === alias.kind && row.target === alias.target && row.reading === alias.reading;
    if (remove !== entries.some(matches)) return;
    store.put(remove ? entries.filter((row) => !matches(row)) : [...entries, alias], key);
    store.put(
      { ...meta, revision: meta.revision + 1, aliasesRevision: (meta.aliasesRevision ?? 0) + 1 },
      'index',
    );
  });
  const channel = new BroadcastChannel(aliasChannelName);
  channel.postMessage('changed');
  channel.close();
}
