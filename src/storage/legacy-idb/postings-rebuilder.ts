import { NORMALIZATION_VERSION } from '../../search/text-normalizer';
import type { IndexStrategy, StoredDocument } from '../../domain/models';
import {
  requestValue,
  transactionDone,
  withWriteTransaction,
  readIndexMeta,
} from '../index-database';
import { decodeContent, decodeDocument } from '../record-decoders';
import { addPostingBatch } from './posting-index';
import { prepareIndexGrams } from '../../services/index-worker-client';

/** 本文を保持したまま方式を切り替える。未完成の索引で候補を絞らない。 */
export async function setIndexStrategy(
  db: IDBDatabase,
  indexStrategy: IndexStrategy,
): Promise<void> {
  if (indexStrategy !== 'text' && indexStrategy !== 'ngram')
    throw new Error('invalid_index_strategy');
  const needsRebuild = await withWriteTransaction(db, ['meta', 'postings'], async (tx) => {
    const meta = await readIndexMeta(tx);
    if (
      meta.indexStrategy === indexStrategy &&
      indexStrategy === 'ngram' &&
      meta.postingsComplete &&
      meta.postingsNormalizationVersion !== NORMALIZATION_VERSION
    ) {
      return true;
    }
    if (
      meta.indexStrategy !== indexStrategy ||
      meta.postingsNormalizationVersion !== NORMALIZATION_VERSION
    ) {
      tx.objectStore('postings').clear();
      tx.objectStore('meta').put(
        {
          ...meta,
          indexStrategy,
          postingsNormalizationVersion: NORMALIZATION_VERSION,
          postingsGeneration: meta.postingsGeneration ?? meta.generation,
          postingsBuild: null,
          postingsComplete: false,
          postingsBuildCursor: null,
          revision: meta.revision + 1,
        },
        'index',
      );
    }

    return false;
  });
  if (needsRebuild) await beginPostingsRebuild(db);
}

/** 検索可能な有効索引を保持して新世代を予約する。停止後も同じ作成位置から再開する。 */
export async function beginPostingsRebuild(db: IDBDatabase): Promise<void> {
  return withWriteTransaction(db, ['meta', 'documents', 'postings'], async (tx) => {
    const meta = await readIndexMeta(tx);
    if (!meta.postingsBuild) {
      const generation =
        (meta.postingsGeneration ?? meta.generation) + (meta.postingsComplete ? 1 : 0);
      const total = await requestValue(tx.objectStore('documents').count());
      if (generation !== (meta.postingsGeneration ?? meta.generation))
        tx.objectStore('postings').delete(
          IDBKeyRange.bound([generation], [generation + 1], false, true),
        );
      tx.objectStore('meta').put(
        {
          ...meta,
          postingsBuild: { generation, cursor: null, processed: 0, total },
          indexPhase: 'indexing',
        },
        'index',
      );
    }
  });
}

/** Worker待ちの前後で世代・再開位置・変更版を照合し、索引と再開位置を一緒に保存する。 */
export async function rebuildPostings(db: IDBDatabase, signal?: AbortSignal): Promise<void> {
  const initialTx = db.transaction('meta');
  const initialDone = transactionDone(initialTx);
  const initial = await readIndexMeta(initialTx);
  await initialDone;
  if (
    initial.indexStrategy !== 'ngram' ||
    (initial.postingsComplete && !initial.postingsBuild) ||
    signal?.aborted
  )
    return;
  await beginPostingsRebuild(db);
  while (!signal?.aborted) {
    const read = db.transaction(['meta', 'documents', 'documentContents']);
    const readDone = transactionDone(read);
    const snapshot = await readIndexMeta(read);
    const build = snapshot.postingsBuild;
    if (!build || snapshot.indexStrategy !== 'ngram') {
      await readDone;
      return;
    }
    const rawRows: unknown[] = await requestValue(
      read
        .objectStore('documents')
        .getAll(
          build.cursor === null ? undefined : IDBKeyRange.lowerBound(build.cursor, true),
          128,
        ),
    );
    const documents = rawRows.map(decodeDocument);
    const items: StoredDocument[] = [];
    let characters = 0;
    // 文書数と実際の文字数で区切る。長い本文を切り詰めず、次の文書を次回に回す。
    for (let offset = 0; offset < documents.length && characters < 2_000_000; offset += 8) {
      const group = await Promise.all(
        documents.slice(offset, offset + 8).map(async (document) => {
          const raw: unknown = await requestValue(
            read.objectStore('documentContents').get([snapshot.generation, document.docNo]),
          );
          const content = decodeContent(raw);
          if (content.generation !== snapshot.generation || content.docNo !== document.docNo)
            throw new Error('storage_record_invalid');
          return { document, content };
        }),
      );
      for (const item of group) {
        items.push(item);
        for (const v of item.content.values) characters += v.literalText.length;
        if (characters >= 2_000_000) break;
      }
    }
    await readDone;
    let grams: ReadonlyMap<number, readonly string[]>;
    try {
      grams = await prepareIndexGrams(items, signal);
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
    if (signal?.aborted) return;
    try {
      const finished = await withWriteTransaction(db, ['meta', 'postings'], async (tx) => {
        const meta = await readIndexMeta(tx);
        if (
          meta.generation !== snapshot.generation ||
          meta.revision !== snapshot.revision ||
          meta.postingsBuild?.generation !== build.generation ||
          meta.postingsBuild.cursor !== build.cursor
        ) {
          return false;
        }
        await addPostingBatch(tx, items, build.generation, signal, grams);
        const last = items.at(-1)?.document;
        if (!last) {
          const oldGeneration = meta.postingsGeneration ?? meta.generation;
          tx.objectStore('meta').put(
            {
              ...meta,
              postingsGeneration: build.generation,
              postingsBuild: null,
              postingsComplete: true,
              postingsNormalizationVersion: NORMALIZATION_VERSION,
              postingsBuildCursor: null,
              indexPhase: 'ready',
              revision: meta.revision + 1,
            },
            'index',
          );
          if (oldGeneration !== build.generation)
            tx.objectStore('postings').delete(
              IDBKeyRange.bound([oldGeneration], [oldGeneration + 1], false, true),
            );
        } else {
          const processed = build.processed + items.length;
          tx.objectStore('meta').put(
            {
              ...meta,
              postingsBuild: {
                ...build,
                cursor: last.docId,
                processed,
                total: Math.max(build.total, processed),
              },
              postingsBuildCursor: last.docId,
              indexPhase: 'indexing',
            },
            'index',
          );
        }
        return !last;
      });
      if (finished) return;
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
  }
}
