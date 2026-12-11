import { MAX_QUERY_TERM_COUNT, MAX_VARIANT_EXPANSIONS } from '../../domain/limits';
import { prepareQuery } from '../../search/prepared-query';
import { prepareRomajiTerm } from '../../search/romaji';
import type {
  ContactRecord,
  ParsedQuery,
  SearchFilters,
  SearchMode,
  StoredDocument,
} from '../../domain/models';
import { getSearchValues, termSearchesField } from '../../search/document-matcher';
import type { SqliteIndex } from './sqlite-index';
import {
  foldKana,
  foldStoredVariants,
  bodyIndexNeedle,
  normalizeText,
  NORMALIZATION_VERSION,
} from '../../search/text-normalizer';

// FTS に保存するトークン（追加異体字・波ダッシュ等）の規則が変わったら世代を上げる。
const SQLITE_GRAMS_VERSION = 1;

export function ensureGramsVersion(index: SqliteIndex): void {
  if (index.meta('gramsVersion') === SQLITE_GRAMS_VERSION) return;
  // 途中で終了しても、次の起動は同じ世代のカーソルから再開する。
  index.database.savepoint(() => {
    if (index.database.selectValue('SELECT 1 FROM documents LIMIT 1'))
      index.setMeta('rebuildCursor', 0);
    index.setMeta('gramsVersion', SQLITE_GRAMS_VERSION);
  });
}

// FTS5's ascii tokenizer treats every non-ASCII scalar as a token character.
// Map ASCII separators into the private-use area, which lets even whitespace and
// quotes participate in a gram. A literal PUA collision only adds candidates.
const ascii = Array.from({ length: 128 }, (_, code) => {
  const ch = String.fromCharCode(code);
  return /[a-z0-9]/u.test(ch) ? ch : String.fromCharCode(0xe000 + code);
});

function addGrams(text: string, target: Set<string>, forIndex: boolean) {
  let previous = '';
  let last = '';
  for (const ch of text) {
    const unit = ascii[ch.charCodeAt(0)] ?? ch;
    if (forIndex) target.add(unit);
    if (last) target.add(last + unit);
    previous = last;
    last = unit;
  }
  if (last && !previous && !forIndex) target.add(last);
}
export function sqliteSearchTokens(text: string): string[] {
  const result = new Set<string>();
  addGrams(text, result, false);
  return [...result];
}

export function sqliteTermTokens(text: string, mode: SearchMode): string[] {
  if (/[\uD800-\uDFFF]/u.test(text)) return [];
  if (mode !== 'literal') return sqliteSearchTokens(normalizeText(text, 'kana'));
  // Normalizing a substring separately can change its edges ("ｶ" inside "ｶﾞ",
  // a combining mark by itself, contextual Greek sigma). Seed only with portions
  // whose normalized form survives in every literal match. The final matcher
  // still tests the complete original query, including punctuation and case.
  const result = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z0-9\p{Script=Han}]+|[ぁ-ゖァ-ヶー]+/gu)) {
    let run = match[0];
    if (/^[ぁ-ゖァ-ヶー]/u.test(run)) {
      const following = text.slice(match.index + run.length);
      if (!following || /^[\p{M}ﾞﾟ]/u.test(following)) run = run.slice(0, -1);
    }
    if (run) addGrams(normalizeText(run, 'kana'), result, false);
  }
  return [...result];
}

export function prioritizeSqliteTokens(terms: Iterable<string>, limit = 64): string[] {
  const buckets: string[][] = [[], [], []];
  for (const token of terms) {
    const priority = /\p{Script=Han}/u.test(token)
      ? 0
      : /[a-z0-9\p{Script=Katakana}]/u.test(token)
        ? 1
        : 2;
    const bucket = buckets[priority];
    if (bucket && bucket.length < limit) bucket.push(token);
  }
  return buckets.flat().slice(0, limit);
}

export type SqliteTermGroups = readonly (readonly (readonly string[])[])[];
const maxMatchTokens = 64;

export function prepareSqliteSeed(
  query: ParsedQuery,
  mode: SearchMode,
  targets: SearchFilters['targetFields'],
  contacts: readonly ContactRecord[],
  romaji = false,
  fullQuery = query,
) {
  let virtual = fullQuery.terms.length !== query.terms.length;
  const required = new Set<string>();
  const alternatives: string[][][] = [];
  for (const term of prepareQuery(query, mode)) {
    if (term.excluded || term.field === 'reading') continue;
    if (
      (romaji && prepareRomajiTerm(term, mode, targets)) ||
      ((term.field === null ||
        term.field === 'person' ||
        term.field === 'from' ||
        term.field === 'to') &&
        contacts.some((contact) =>
          contact.names.some((name) => {
            const text = normalizeText(name, mode);
            return term.needles.some((needle) => text.includes(needle));
          }),
        ))
    ) {
      virtual = true;
      continue;
    }
    const body = termSearchesField(term, 'body', targets);
    const spellings = term.needles.map((needle) =>
      sqliteTermTokens(body && mode !== 'literal' ? bodyIndexNeedle(needle) : needle, mode),
    );
    // An unseedable spelling can still match, so do not require this term in MATCH.
    if (spellings.some((tokens) => !tokens.length)) continue;
    if (spellings.length === 1) {
      for (const token of spellings[0] ?? []) required.add(token);
    } else {
      alternatives.push(spellings);
    }
  }
  const terms = prioritizeSqliteTokens(required, maxMatchTokens);
  let remaining = maxMatchTokens - terms.length;
  const termGroups: string[][][] = [];
  for (const spellings of alternatives) {
    // Keep every OR branch, even under the cap. Dropping an entire AND term
    // only widens the seed; dropping a spelling would lose legitimate matches.
    if (remaining < spellings.length) continue;
    const perSpelling = Math.floor(remaining / spellings.length);
    const group = spellings.map((tokens) => prioritizeSqliteTokens(tokens, perSpelling));
    termGroups.push(group);
    for (const tokens of group) remaining -= tokens.length;
  }
  const bodySpellings = virtual ? prepareBodySpellings(fullQuery, mode, targets) : undefined;
  return { terms, termGroups, ...(bodySpellings ? { bodySpellings } : {}) };
}

// Any positive term can match in a body while the others match headers. Keep
// every spelling in the union, including terms removed from the candidate seed.
function prepareBodySpellings(
  query: ParsedQuery,
  mode: SearchMode,
  targets: SearchFilters['targetFields'],
) {
  const terms = prepareQuery(query, mode).filter((term) =>
    (['body', 'attachment', 'file'] as const).some((field) =>
      termSearchesField(term, field, targets),
    ),
  );
  if (!terms.length || terms.some((term) => term.excluded)) return undefined;
  // A body region may end inside a normalization sequence. For such spellings
  // keep a stable run, or fetch the body if there is none.
  const spellings = terms.flatMap((term) =>
    term.needles.map((needle) =>
      sqliteTermTokens(
        mode !== 'literal' && termSearchesField(term, 'body', targets)
          ? bodyIndexNeedle(needle)
          : needle,
        mode,
      ),
    ),
  );
  if (!spellings.length || spellings.some((tokens) => !tokens.length)) return undefined;
  const limit = Math.max(1, Math.floor(maxMatchTokens / spellings.length));
  return spellings.map((tokens) => prioritizeSqliteTokens(tokens, limit));
}

export function sqliteBodyExpression(spellings: readonly (readonly string[])[]): string {
  if (!Array.isArray(spellings) || spellings.length > MAX_QUERY_TERM_COUNT * MAX_VARIANT_EXPANSIONS)
    throw new Error('invalid_search_tokens');
  const budget = Math.max(maxMatchTokens, spellings.length);
  let count = 0;
  return spellings
    .map((tokens: readonly string[]) => {
      if (!Array.isArray(tokens) || !tokens.length || (count += tokens.length) > budget)
        throw new Error('invalid_search_tokens');
      return '(' + sqliteMatchExpression(tokens) + ')';
    })
    .join(' OR ');
}

export function sqliteMatchExpression(
  terms: readonly string[],
  groups: SqliteTermGroups = [],
): string {
  // The caller sends grams, never FTS syntax. Only encoded unigram/bigram
  // literals enter the bound MATCH parameter; grouping and operators are fixed.
  if (
    !Array.isArray(terms) ||
    terms.length > maxMatchTokens ||
    !Array.isArray(groups) ||
    groups.length > maxMatchTokens
  )
    throw new Error('invalid_search_tokens');
  let count = 0;
  const quote = (token: string) => {
    if (
      typeof token !== 'string' ||
      ++count > maxMatchTokens ||
      token.length > 4 ||
      !/^(?:[a-z0-9]|[^\x00-\x7f\uD800-\uDFFF]){1,2}$/u.test(token)
    )
      throw new Error('invalid_search_tokens');
    return '"' + token + '"';
  };
  const operands = terms.map(quote);
  for (const group of groups) {
    if (!Array.isArray(group) || !group.length || group.length > MAX_VARIANT_EXPANSIONS)
      throw new Error('invalid_search_tokens');
    const options = group.map((tokens) => {
      if (!Array.isArray(tokens) || !tokens.length || tokens.length > maxMatchTokens - count)
        throw new Error('invalid_search_tokens');
      return '(' + tokens.map(quote).join(' AND ') + ')';
    });
    operands.push('(' + options.join(' OR ') + ')');
  }
  return operands.join(' AND ');
}

export function indexTokens(row: StoredDocument): string {
  const unique = new Set<string>();
  const texts = new Set<string>();
  for (const value of getSearchValues(row)) {
    const folded =
      row.content.normalizationVersion === NORMALIZATION_VERSION
        ? foldKana(foldStoredVariants(value.normalizedText))
        : normalizeText(value.literalText, 'kana');
    if (!texts.has(folded)) {
      texts.add(folded);
      addGrams(folded, unique, true);
    }
  }
  return [...unique].join(' ');
}
