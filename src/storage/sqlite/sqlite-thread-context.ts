import type { Database } from '@sqlite.org/sqlite-wasm';
import type { ContentLevel, DocumentRecord } from '../../domain/models';
import type { ThreadContextSeed } from '../../search/threads';
import { headerMessageIdSql } from './sqlite-schema';

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192;
}

export function validThreadContextRequest(
  seeds: readonly ThreadContextSeed[],
  folders: readonly string[],
) {
  return (
    Array.isArray(folders) &&
    folders.length <= 10000 &&
    folders.every(validKey) &&
    Array.isArray(seeds) &&
    seeds.length <= 200 &&
    seeds.every(
      (seed: ThreadContextSeed) =>
        seed &&
        validKey(seed.threadKey) &&
        (seed.relatedKeys === undefined ||
          (Array.isArray(seed.relatedKeys) &&
            seed.relatedKeys.length <= 200 &&
            seed.relatedKeys.every(validKey))) &&
        Array.isArray(seed.ancestorIds) &&
        seed.ancestorIds.length <= 100 &&
        seed.ancestorIds.every(validKey) &&
        [seed.anchorMs, seed.fromMs, seed.toMs].every(
          (ms) => ms === undefined || Number.isSafeInteger(ms),
        ),
    )
  );
}

// Drive a bounded date range lookup from each visible thread. SQLite can walk the
// thread/date index in either direction without sorting the entire conversation.
function neighbors(range: string, order: 'ASC' | 'DESC') {
  return `SELECT s.seed, n.value AS doc_no, 0 AS ancestor FROM lookups s CROSS JOIN json_each((
    SELECT json_group_array(doc_no) FROM (
      SELECT d.doc_no FROM documents d WHERE d.thread_key=s.thread AND ${range}
        AND d.folder_key IN scope ORDER BY d.sent_at_ms ${order} LIMIT 100
    )
  )) n`;
}

export function threadContextHeaders(
  database: Database,
  seeds: readonly ThreadContextSeed[],
  folders: readonly string[],
  level?: ContentLevel,
): DocumentRecord[] {
  if (!seeds.length || !folders.length) return [];
  // Only doc numbers and timestamps participate in ranking. Payloads are never selected.
  // Look up ancestors separately because the root may have a different subject or thread key.
  return database
    .selectValues(
      `
    WITH seeds AS MATERIALIZED (
      SELECT key AS seed, value->>'$.threadKey' AS thread, value->'$.relatedKeys' AS related,
        value->'$.ancestorIds' AS ancestors, value->>'$.fromMs' AS earliest,
        value->>'$.toMs' AS latest, value->>'$.anchorMs' AS anchor
      FROM json_each(?)
    ), keys AS MATERIALIZED (
      SELECT seed, thread FROM seeds
      UNION SELECT s.seed, k.value FROM seeds s CROSS JOIN json_each(s.related) k
    ), lookups AS MATERIALIZED (
      SELECT k.seed, k.thread, s.anchor,
        coalesce(CASE WHEN substr(k.thread,1,5)='subj:' THEN s.earliest END,-1e20) AS earliest,
        coalesce(CASE WHEN substr(k.thread,1,5)='subj:' THEN s.latest END,1e20) AS latest,
        (substr(k.thread,1,5)!='subj:' OR (s.earliest IS NULL AND s.latest IS NULL)) AS undated
      FROM keys k JOIN seeds s ON s.seed=k.seed
    ), scope AS MATERIALIZED (
      SELECT folder_key FROM folders WHERE is_selected=1 AND folder_key IN (SELECT value FROM json_each(?))
    ), ancestor_ids AS (
      SELECT s.seed, a.value AS id FROM seeds s CROSS JOIN json_each(s.ancestors) a
      UNION SELECT seed, substr(thread,5) FROM keys WHERE substr(thread,1,4)='ref:'
    ), candidates AS (
      ${neighbors('d.sent_at_ms BETWEEN s.earliest AND min(s.latest,coalesce(s.anchor,s.latest))', 'DESC')}
      UNION ALL
      ${neighbors('d.sent_at_ms>s.anchor AND d.sent_at_ms BETWEEN s.earliest AND s.latest', 'ASC')}
      UNION ALL
      ${neighbors('d.sent_at_ms IS NULL AND s.undated', 'DESC')}
      UNION ALL
      SELECT a.seed, d.doc_no, 1
      FROM ancestor_ids a CROSS JOIN document_payloads p ON ${headerMessageIdSql}=a.id
        CROSS JOIN documents d ON d.doc_no=p.doc_no WHERE d.folder_key IN scope
    ), members AS (
      SELECT seed, doc_no, max(ancestor) AS ancestor FROM candidates GROUP BY seed, doc_no
    ), ranked AS (
      SELECT m.doc_no, row_number() OVER (PARTITION BY m.seed ORDER BY m.ancestor DESC,
        abs(d.sent_at_ms-s.anchor) IS NULL, abs(d.sent_at_ms-s.anchor),
        d.sent_at_ms DESC, m.doc_no) AS position
      FROM members m JOIN seeds s ON s.seed=m.seed JOIN documents d ON d.doc_no=m.doc_no
    )
    SELECT CASE WHEN ?=1 OR d.body_state='encrypted' THEN json_set(header,'$.hasAttachments',NULL) ELSE header END
    FROM (SELECT doc_no, json_remove(header_text,'$.headerReadings','$.headerReadingVersion','$.syncState') AS header FROM document_payloads) p
    JOIN documents d USING(doc_no)
    WHERE p.doc_no IN (SELECT doc_no FROM ranked WHERE position<=100)
  `,
      [JSON.stringify(seeds), JSON.stringify(folders), Number(level === 'headers')],
    )
    .map((header) => JSON.parse(String(header)) as DocumentRecord);
}
