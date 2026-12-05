import type { IndexedDbIndexReader } from '../storage/legacy-idb/indexed-db-index-reader';
import type { IndexMutationWriter } from '../storage/index-mutation-writer';
import type { ApiFolder } from '../thunderbird/api-types';
import type { ThunderbirdGateway } from '../thunderbird/thunderbird-gateway';

/** 選択解除されたフォルダー配下の文書をインデックスから削除する。 */
export async function removeUnselectedFolderDocuments(
  reader: IndexedDbIndexReader,
  writer: IndexMutationWriter,
  selectedKeys: ReadonlySet<string>,
  scopeRevision: number,
  affectedFolders?: ReadonlySet<string>,
  interrupted?: () => boolean,
): Promise<void> {
  for (const row of await reader.folderCounts()) {
    if (
      row.documentCount === 0 ||
      selectedKeys.has(row.folderKey) ||
      (affectedFolders && !affectedFolders.has(row.folderKey))
    )
      continue;
    if (interrupted?.()) return;
    for await (const documents of reader.iterateHeaders(row.folderKey)) {
      if (interrupted?.()) return;
      await writer.remove(
        documents.map((item) => item.docId),
        scopeRevision,
      );
    }
  }
}

/** フォルダーの移動・名前変更・削除に合わせて対象範囲と既存文書の folderKey を更新する。 */
export async function migrateIndexedFolder(
  reader: IndexedDbIndexReader,
  writer: IndexMutationWriter,
  gateway: ThunderbirdGateway,
  original: ApiFolder,
  next?: ApiFolder,
): Promise<boolean> {
  const oldScope = await reader.readScope();
  const wasPaused = (await reader.readMeta()).isPaused;
  const affected = oldScope.filter(
    (folder) =>
      folder.accountId === original.accountId &&
      (folder.path === original.path ||
        folder.path.startsWith(original.path === '/' ? '/' : `${original.path}/`)),
  );
  const oldKeys = new Set(affected.map((folder) => folder.folderKey));
  const fresh = await gateway.folders(
    new Set(
      oldScope
        .filter((folder) => folder.isSelected && !oldKeys.has(folder.folderKey))
        .map((folder) => folder.folderKey),
    ),
  );
  const mapping = new Map<string, string>();
  if (next)
    for (const old of affected) {
      const newPath = next.path + old.path.slice(original.path.length);
      const found = fresh.find(
        (folder) => folder.accountId === next.accountId && folder.path === newPath,
      );
      if (found) mapping.set(old.folderKey, found.folderKey);
    }
  const selectedNew = new Set(
    affected.filter((folder) => folder.isSelected).map((folder) => mapping.get(folder.folderKey)),
  );
  const revision = await writer.replaceScope(
    fresh.map((folder) => ({
      ...folder,
      isSelected: folder.isSelected || selectedNew.has(folder.folderKey),
    })),
  );
  for await (const batch of reader.iterateDocuments())
    for (const item of batch) {
      if (!oldKeys.has(item.document.folderKey)) continue;
      const newKey = mapping.get(item.document.folderKey);
      if (newKey)
        await writer.upsert(
          {
            document: { ...item.document, folderKey: newKey, version: item.document.version + 1 },
            content: item.content,
          },
          item.document.version,
          revision,
        );
      else await writer.remove([item.document.docId], revision);
    }
  return wasPaused;
}
