import type { SqlValue } from '@sqlite.org/sqlite-wasm';
import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate';
import type {
  DocumentRecord,
  IndexedTextRecord,
  IndexedFieldValue,
  StoredDocument,
} from '../../domain/models';
import { NORMALIZATION_VERSION, normalizeForIndex } from '../../search/text-normalizer';

export type SqliteWireRow = Record<string, SqlValue>;

export const MAX_BATCH_CHARACTERS = 1024 * 1024;

export function expandedCharacters(row: StoredDocument, wire: SqliteWireRow): number {
  const header = typeof wire.header_text === 'string' ? wire.header_text.length : 0;
  return row.content.values.reduce((sum, value) => sum + value.literalText.length, header);
}

export function wireBytes(row: SqliteWireRow): number {
  const header = row.header_text,
    body = row.payload;
  return (
    128 +
    (typeof header === 'string' ? header.length * 2 : 0) +
    (typeof body === 'string'
      ? body.length * 2
      : body && typeof body === 'object'
        ? body.byteLength
        : 0)
  );
}

type CompactField = Omit<IndexedFieldValue, 'normalizedText'> & {
  verbatim?: true;
  normalizedText?: string;
};
type CompactContent = Omit<IndexedTextRecord, 'values'> & { values: CompactField[] };

export function contentPayload(content: IndexedTextRecord): string | Uint8Array {
  // As in IndexedDB's compact format, store the literal only. Mark fields that
  // are already normalized so hydration needs no normalization work for them.
  const values = content.values.map(({ normalizedText, ...value }) =>
    normalizedText === value.literalText ? { ...value, verbatim: true } : value,
  );
  const json = JSON.stringify({ ...content, values });
  return json.length >= 4096 ? deflateSync(strToU8(json), { level: 1 }) : json;
}
function hydrateContent(content: CompactContent): IndexedTextRecord {
  // JSON.parse gives each call private mutable fields. Install the lazy value
  // on those objects directly so opening one candidate creates no field copies.
  for (const field of content.values) {
    if (field.verbatim) {
      delete field.verbatim;
      field.normalizedText = field.literalText;
    } else if (field.normalizedText === undefined) {
      let cached: string | undefined;
      Object.defineProperty(field, 'normalizedText', {
        enumerable: true,
        get: () => (cached ??= normalizeForIndex(field.literalText)),
      });
    }
  }
  return content as IndexedTextRecord;
}

export function decodeRow(row: SqliteWireRow): StoredDocument {
  const body = row.payload;
  if (
    typeof row.header_text !== 'string' ||
    (typeof body !== 'string' && !(body && typeof body === 'object' && ArrayBuffer.isView(body)))
  )
    throw new Error('sqlite_payload_invalid');
  return {
    document: JSON.parse(row.header_text) as DocumentRecord,
    content: hydrateContent(
      JSON.parse(
        typeof body === 'string'
          ? body
          : strFromU8(inflateSync(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))),
      ) as CompactContent,
    ),
  };
}

export function decodeHeaderOnlyRow(row: SqliteWireRow, generation: number): StoredDocument {
  if (typeof row.header_text !== 'string') throw new Error('sqlite_payload_invalid');
  const document = JSON.parse(row.header_text) as DocumentRecord;
  const sync = document.syncState;
  return {
    bodyOmitted: true,
    document,
    content: {
      generation: sync?.generation ?? generation,
      docNo: document.docNo,
      normalizationVersion: sync?.normalizationVersion ?? NORMALIZATION_VERSION,
      extractionVersion: sync?.extractionVersion ?? 1,
      values: [],
      bodyFingerprint: sync?.bodyFingerprint ?? null,
      bodyState: sync?.bodyState ?? { kind: 'pending' },
      ...(sync?.verificationState ? { verificationState: sync.verificationState } : {}),
    },
  };
}
