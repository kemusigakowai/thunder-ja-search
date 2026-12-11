import type { DocumentRecord, HeaderReading } from '../domain/models';
import { headerNames } from '../search/readings';
import { runIndexWork } from './index-worker-client';

/** Compute only distinct subject/display-name strings, outside the database transaction. */
export async function prepareHeaderReadings(
  documents: readonly Pick<DocumentRecord, 'docId' | 'subject' | 'fromValues' | 'toValues'>[],
  signal?: AbortSignal,
) {
  const result = new Map<string, readonly HeaderReading[]>();
  if (!documents.length) return result;
  const names = [...new Set(documents.flatMap(headerNames))];
  const readings = await runIndexWork({ type: 'readings', names }, signal);
  const byName = new Map(readings.map((row) => [row.original, row]));
  for (const doc of documents)
    result.set(
      doc.docId,
      headerNames(doc).map((name) => {
        const row = byName.get(name);
        if (!row) throw new Error('reading_index_incomplete');
        return row;
      }),
    );
  return result;
}
