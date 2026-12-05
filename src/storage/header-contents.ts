import { limitStoredContent } from './content-level';
import type { ContentLevel, DocumentRecord, StoredDocument } from '../domain/models';
import { NORMALIZATION_VERSION } from '../search/text-normalizer';
import { requestValue } from './index-database';
import { decodeContent } from './record-decoders';

/** Read content only for headers already matched, on the same snapshot as those headers. */
export async function readHeaderContents(
  tx: IDBTransaction,
  generation: number,
  headers: readonly DocumentRecord[],
  level: ContentLevel | undefined,
): Promise<readonly StoredDocument[]> {
  if (level === 'headers')
    return headers.map((document) => ({
      document,
      content: {
        generation,
        docNo: document.docNo,
        normalizationVersion: NORMALIZATION_VERSION,
        extractionVersion: 1,
        bodyFingerprint: null,
        bodyState:
          document.syncState?.bodyState.kind === 'encrypted'
            ? document.syncState.bodyState
            : { kind: 'pending' },
        values: [],
      },
    }));
  const store = tx.objectStore('documentContents');
  const rows = await Promise.all(
    headers.map(async (document) => {
      const raw: unknown = await requestValue(store.get([generation, document.docNo]));
      if (raw === undefined) return null;
      const content = decodeContent(raw);
      if (content.docNo !== document.docNo || content.generation !== generation)
        throw new Error('storage_record_invalid');
      return limitStoredContent({ document, content }, level);
    }),
  );
  return rows.filter((row): row is StoredDocument => row !== null);
}
