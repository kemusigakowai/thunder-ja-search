import {
  calculateDocumentReadings,
  MissingReadingDictionary,
  READING_DICTIONARY_VERSION,
} from '../../search/readings';
import { loadReadings } from '../../workers/reading-dictionary';
import { decodeDocument } from '../record-decoders';
import type { SqliteIndex } from './sqlite-index';
import type { SqlitePrimary } from './sqlite-primary';
import type { DocumentRecord } from '../../domain/models';

const dictionaryPath = '../reading-dictionary.tsv';

export function ensureReadingVersion(index: SqliteIndex): void {
  if (index.meta('readingVersion') === READING_DICTIONARY_VERSION) return;
  index.database.savepoint(() => {
    const populated = index.database.selectValue('SELECT 1 FROM documents LIMIT 1');
    index.setMeta('readingCursor', populated ? 0 : -1);
    index.setMeta('readingVersion', READING_DICTIONARY_VERSION);
  });
}

export async function currentSqliteHeader(document: DocumentRecord): Promise<DocumentRecord> {
  if (document.headerReadingVersion === READING_DICTIONARY_VERSION && document.headerReadings)
    return document;
  await loadReadings(dictionaryPath);
  return { ...document, ...calculateDocumentReadings(document) };
}

/** The unloaded-dictionary guard stops before the first stale header is written.
 * Empty pages and pages already updated by sync can advance even without the TSV. */
function writeReadingBatch(primary: SqlitePrimary, limit: number): boolean {
  const index = primary.index;
  return index.database.savepoint(() => {
    const cursor = index.meta('readingCursor');
    if (cursor < 0) return false;
    // Finish the SELECT before modifying its table. Stop after a large header
    // even if the normal 256-row page is not full.
    const rows: { docNo: number; text: string }[] = [];
    let characters = 0;
    const maxCharacters = 512 * 1024;
    const select = index.database.prepare(
      'SELECT doc_no,header_text FROM document_payloads WHERE doc_no>? ORDER BY doc_no LIMIT ?',
    );
    try {
      select.bind([cursor, limit]);
      while (characters < maxCharacters && select.step()) {
        const text = String(select.get(1));
        rows.push({ docNo: Number(select.get(0)), text });
        characters += text.length;
      }
    } finally {
      select.finalize();
    }
    const update = index.database.prepare(
      'UPDATE document_payloads SET header_text=? WHERE doc_no=?',
    );
    let updated = false;
    try {
      for (const row of rows) {
        const doc = decodeDocument(JSON.parse(row.text));
        if (doc.docNo !== row.docNo) throw Error('storage_record_invalid');
        if (doc.headerReadingVersion === READING_DICTIONARY_VERSION) continue;
        update
          .bind([JSON.stringify({ ...doc, ...calculateDocumentReadings(doc) }), doc.docNo])
          .stepReset();
        updated = true;
      }
    } finally {
      update.finalize();
    }
    if (updated) primary.advanceReadingRevision();
    const more = rows.length === limit || characters >= maxCharacters;
    index.setMeta('readingCursor', more ? (rows.at(-1)?.docNo ?? cursor) : -1);
    return more;
  });
}

export async function updateSqliteReadings(primary: SqlitePrimary, limit = 256): Promise<boolean> {
  if (primary.index.meta('readingCursor') < 0) return false;
  try {
    return writeReadingBatch(primary, limit);
  } catch (error) {
    if (!(error instanceof MissingReadingDictionary)) throw error;
  }
  await loadReadings(dictionaryPath);
  // Flags, removals or clear may have committed while the local TSV was loading.
  return writeReadingBatch(primary, limit);
}
