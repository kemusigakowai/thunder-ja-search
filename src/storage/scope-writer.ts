import { limitStoredContent } from './content-level';
import { markSqliteDocument } from './index-database';
import type { ContentLevel, FolderChoice, FolderRecord, IndexMeta } from '../domain/models';
import { requestValue, withWriteTransaction, readIndexMeta } from './index-database';
import {
  encodeDocument,
  encodeContent,
  decodeContent,
  decodeDocument,
  decodeFolder,
} from './record-decoders';
import { adjustFolderCounts } from './folder-counts';

/** 表示名だけを更新し、対象範囲・本文・内部パスを維持する。 */
export async function refreshFolderLabels(
  db: IDBDatabase,
  folders: readonly FolderRecord[],
): Promise<void> {
  return withWriteTransaction(db, ['folderStates', 'meta'], async (tx) => {
    const meta = await readIndexMeta(tx);
    let changed = false;
    for (const folder of folders) {
      decodeFolder(folder);
      const raw: unknown = await requestValue(tx.objectStore('folderStates').get(folder.folderKey));
      if (raw === undefined) continue;
      const old = decodeFolder(raw);
      if (old.name === folder.name && old.accountName === folder.accountName) continue;
      tx.objectStore('folderStates').put({
        ...old,
        name: folder.name,
        accountName: folder.accountName,
      });
      changed = true;
    }
    if (changed) tx.objectStore('meta').put({ ...meta, revision: meta.revision + 1 }, 'index');
  });
}

export async function replaceScope(
  db: IDBDatabase,
  folders: readonly FolderChoice[],
  level?: ContentLevel,
): Promise<number> {
  return withWriteTransaction(
    db,
    ['folderStates', 'meta', 'documents', 'documentContents', 'folderCounts', 'jobs', 'postings'],
    async (tx) => {
      const meta = await readIndexMeta(tx);
      const previous = meta.contentLevel ?? 'files';
      const narrow =
        level !== undefined && level !== previous && (level === 'headers' || previous === 'files');
      if (narrow) await removeExcludedContent(tx, meta, level);
      tx.objectStore('folderStates').clear();
      for (const folder of folders) tx.objectStore('folderStates').put(decodeFolder(folder));
      tx.objectStore('meta').put(
        {
          ...meta,
          ...(level ? { contentLevel: level } : {}),
          ...(narrow
            ? {
                postingsBuild: null,
                postingsComplete: false,
                postingsBuildCursor: null,
                indexPhase: 'idle',
              }
            : {}),
          scopeRevision: meta.scopeRevision + 1,
          revision: meta.revision + 1,
        },
        'index',
      );
      return meta.scopeRevision + 1;
    },
  );
}

/** 設定と保存値を同時に切り替える。終了・容量不足時はトランザクション全体が戻る。 */
async function removeExcludedContent(
  tx: IDBTransaction,
  meta: IndexMeta,
  level: ContentLevel,
): Promise<void> {
  const docs = tx.objectStore('documents');
  const contents = tx.objectStore('documentContents');
  tx.objectStore('postings').clear();
  if (level === 'headers') tx.objectStore('jobs').clear();
  let after: IDBValidKey | undefined;
  for (;;) {
    const keys = await requestValue(
      docs.getAllKeys(after === undefined ? undefined : IDBKeyRange.lowerBound(after, true), 128),
    );
    if (!keys.length) break;
    for (const key of keys) {
      const document = decodeDocument(await requestValue(docs.get(key)));
      const raw: unknown = await requestValue(contents.get([meta.generation, document.docNo]));
      if (raw === undefined) continue;
      const old = decodeContent(raw);
      const previous = { document, content: old };
      const limited = limitStoredContent(previous, level);
      if (limited === previous) continue;
      const { document: updated, content: next } = limited;
      await adjustFolderCounts(
        tx,
        { document, content: old },
        { document: updated, content: next },
      );
      contents.put(encodeContent(next));
      markSqliteDocument(tx, updated.docNo);
      docs.put(encodeDocument(updated));
    }
    after = keys.at(-1);
  }
}
