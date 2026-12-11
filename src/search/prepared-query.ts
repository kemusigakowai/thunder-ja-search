import type { ParsedQuery, SearchMode, SearchTerm } from '../domain/models';
import { expandOkuriganaVariants } from './okurigana-variants';
import { foldKana, normalizeText } from './text-normalizer';

export interface PreparedTerm extends SearchTerm {
  readonly needle: string;
  readonly needles: readonly string[];
}

export function termNeedles(term: SearchTerm, mode: SearchMode): readonly string[] {
  const needle = normalizeText(term.text, mode === 'kana' ? 'normalized' : mode);
  return term.field === 'reading' || (term.field === 'person' && needle.includes('@'))
    ? [mode === 'kana' ? foldKana(needle) : needle]
    : expandOkuriganaVariants(needle, mode);
}

const prepared = new WeakMap<ParsedQuery, Map<SearchMode, readonly PreparedTerm[]>>();
export function prepareQuery(query: ParsedQuery, mode: SearchMode): readonly PreparedTerm[] {
  let byMode = prepared.get(query);
  if (!byMode) prepared.set(query, (byMode = new Map()));
  const previous = byMode.get(mode);
  if (previous) return previous;
  const terms = query.terms.map((term) => {
    const needles = termNeedles(term, mode);
    return { ...term, needle: needles[0] ?? '', needles };
  });
  byMode.set(mode, terms);
  return terms;
}

export function includesNeedle(text: string, needles: readonly string[]): boolean {
  if (needles.length === 1) return text.includes(needles[0] ?? '');
  return needles.some((needle) => text.includes(needle));
}
