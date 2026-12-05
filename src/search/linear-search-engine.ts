import { prepareDocumentMatcher } from './document-matcher.js';
import { compareSearchHits } from './result-order.js';
import type {
  ContactRecord,
  ParsedQuery,
  SearchFilters,
  SearchMode,
  StoredDocument,
} from '../domain/models.js';

/** テストで検索結果を比較するための実装。本番の検索は IndexedDbIndexReader.iterateRanked を使う。
 * 配列入力の比較基準。永続DBの読取りは呼出し側が担当する。 */
export class LinearSearchEngine {
  search(
    documents: readonly StoredDocument[],
    query: ParsedQuery,
    filters: SearchFilters,
    mode: SearchMode = 'normalized',
    contacts: readonly ContactRecord[] = [],
  ): readonly StoredDocument[] {
    return documents
      .filter(prepareDocumentMatcher(query, filters, mode, contacts))
      .sort((a, b) => compareSearchHits(a.document, b.document));
  }
}
