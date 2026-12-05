import { getSearchValues, matchDocument, matchesContactTerm } from './document-matcher.js';
import { prepareQuery } from './prepared-query';
import { generateGrams } from './gram-generator.js';
import { compareSearchHits } from './result-order.js';
import { normalizeText } from './text-normalizer.js';
import type {
  ContactRecord,
  ParsedQuery,
  SearchField,
  SearchFilters,
  SearchMode,
  StoredDocument,
} from '../domain/models.js';

/** テストで検索結果を比較するための実装。本番の検索は IndexedDbIndexReader.iterateRanked を使う。
 * メモリー内のpostingによる比較用検索。永続postingの読取りとは分離する。 */
export class NgramSearchEngine {
  search(
    documents: readonly StoredDocument[],
    query: ParsedQuery,
    filters: SearchFilters,
    mode: SearchMode = 'normalized',
    contacts: readonly ContactRecord[] = [],
  ): readonly StoredDocument[] {
    const postings = new Map<SearchField, Map<string, Set<number>>>();
    for (const stored of documents) {
      for (const value of getSearchValues(stored)) {
        let fieldPostings = postings.get(value.field);
        if (fieldPostings === undefined) {
          fieldPostings = new Map();
          postings.set(value.field, fieldPostings);
        }
        for (const gram of generateGrams(normalizeText(value.literalText, mode))) {
          let posting = fieldPostings.get(gram);
          if (posting === undefined) {
            posting = new Set();
            fieldPostings.set(gram, posting);
          }
          posting.add(stored.document.docNo);
        }
      }
    }
    let candidates = new Set(documents.map((stored) => stored.document.docNo));
    for (const term of prepareQuery(query, mode)) {
      if (term.excluded || term.field === 'reading') continue;

      const termCandidates = new Set<number>();
      for (const needle of term.needles) {
        const grams = generateGrams(needle);
        for (const [field, fieldPostings] of postings) {
          if (
            term.field === 'person'
              ? field !== 'from' && field !== 'to'
              : term.field !== null && field !== term.field
          )
            continue;
          const fieldSets = grams.map((gram) => fieldPostings.get(gram) ?? new Set<number>());
          const first = fieldSets[0];
          if (first !== undefined) {
            for (const docNo of first) {
              if (fieldSets.every((set) => set.has(docNo))) termCandidates.add(docNo);
            }
          }
        }
        // 正規化で空になる語もsubstring基準と同じ結果にする。
        if (grams.length === 0)
          documents.forEach((stored) => termCandidates.add(stored.document.docNo));
      }
      for (const stored of documents) {
        if (matchesContactTerm(stored, term, mode, contacts))
          termCandidates.add(stored.document.docNo);
      }
      candidates = new Set([...candidates].filter((docNo) => termCandidates.has(docNo)));
    }
    return documents
      .filter(
        (stored) =>
          candidates.has(stored.document.docNo) &&
          matchDocument(stored, query, filters, mode, contacts),
      )
      .sort((a, b) => compareSearchHits(a.document, b.document));
  }
}
