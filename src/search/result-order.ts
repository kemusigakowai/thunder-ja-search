import type { DocumentRecord, SortOrder } from '../domain/models.js';

/** DB v2の複合キーと同じ順に比較する。日時不明は並び順にかかわらず末尾。 */
export function compareSearchHits(
  a: Pick<DocumentRecord, 'sentAtMs' | 'docNo'> & { score?: number },
  b: Pick<DocumentRecord, 'sentAtMs' | 'docNo'> & { score?: number },
  order: SortOrder = 'desc',
): number {
  if (order === 'relevance' && (a.score ?? 0) !== (b.score ?? 0))
    return (b.score ?? 0) - (a.score ?? 0);
  if (a.sentAtMs === null && b.sentAtMs !== null) return 1;
  if (b.sentAtMs === null && a.sentAtMs !== null) return -1;
  if (a.sentAtMs !== null && b.sentAtMs !== null && a.sentAtMs !== b.sentAtMs) {
    return order !== 'asc' ? b.sentAtMs - a.sentAtMs : a.sentAtMs - b.sentAtMs;
  }
  return order === 'asc' && a.sentAtMs !== null ? b.docNo - a.docNo : a.docNo - b.docNo;
}
