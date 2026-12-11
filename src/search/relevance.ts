import { bodyMatches } from './body-matches';
import type {
  ContactRecord,
  IndexedFieldValue,
  ParsedQuery,
  SearchField,
  SearchMode,
  StoredDocument,
} from '../domain/models';
import { RankedDocumentValues, matchesContactTerm, termSearchesField } from './document-matcher';
import { subjectBoundaryBonus } from './japanese-segmenter';
import { includesNeedle, prepareQuery } from './prepared-query';
import {
  aliasFields,
  matchingAliases,
  selectsAddressAlias,
  type CustomAlias,
} from './custom-alias';
import {
  bodyBoundaryCanChangeText,
  bodyRegions,
  allowedPiece,
  type BodyFilters,
} from './body-regions';
import { matchesRomajiHeader, prepareRomajiTerm } from './romaji';
import { headerReading } from './readings';
import { stableBodyNeedle, normalizeText } from './text-normalizer';

function occurrences(text: string, needles: readonly string[], limit: number): number {
  const needle = needles[0];
  if (!needle) return 0;
  if (needles.length > 1) {
    let start = 0,
      count = 0;
    while (count < limit) {
      let first = Infinity,
        width = 0;
      for (const variant of needles) {
        const at = text.indexOf(variant, start);
        if (at >= 0 && (at < first || (at === first && width < variant.length))) {
          first = at;
          width = variant.length;
        }
      }
      if (!width) break;
      count++;
      start = first + width;
    }
    return count;
  }
  let count = 0;
  for (
    let i = text.indexOf(needle);
    i >= 0 && count < limit;
    i = text.indexOf(needle, i + needle.length)
  )
    count++;
  return count;
}

export function prepareRelevance(
  query: ParsedQuery,
  mode: SearchMode,
  contacts: readonly ContactRecord[],
  targets?: readonly SearchField[],
  romaji = false,
  now = Date.now(),
  aliases: readonly CustomAlias[] = [],
  rankedValues = new RankedDocumentValues(mode),
  filters: BodyFilters = {},
) {
  const terms = prepareQuery(query, mode)
    .filter((t) => !t.excluded && t.needle)
    .map((t) => ({
      ...t,
      stableNeedles: t.needles.every(stableBodyNeedle),
      kanaNeedle: t.field === 'reading' ? normalizeText(t.text, 'kana') : '',
      personal: selectsAddressAlias(t, mode, romaji, aliases),
      aliases: matchingAliases(t, mode, romaji, aliases),
      romaji: romaji ? prepareRomajiTerm(t, mode, targets) : null,
    }));
  const registered = new Set(aliases.filter((a) => a.kind === 'address').map((a) => a.target));
  const subjectSegments = new Map<string, { needle: string; score: number }>();
  return (stored: StoredDocument): number => {
    const { document } = stored;
    const age = document.sentAtMs === null ? Infinity : Math.max(0, now - document.sentAtMs);
    let score = 2 / (1 + age / (365 * 86400000));
    const values = rankedValues.forRow(stored);
    const bodies = new Map<
      IndexedFieldValue,
      { piece: ReturnType<typeof bodyRegions>[number]; text: string }[]
    >();
    for (const term of terms) {
      const fields = new Set<SearchField>();
      let body = 0,
        quoted = false,
        low = false,
        bonus = 0;
      for (const value of values) {
        const field = value.field;
        if (!termSearchesField(term, field, targets)) continue;
        if (fields.has(field) || (field === 'body' && body >= 8)) continue;
        const text = rankedValues.text(value);
        const fullMatch = includesNeedle(text, term.needles);
        if (
          !fullMatch &&
          (field !== 'body' ||
            mode === 'literal' ||
            term.stableNeedles ||
            !bodyBoundaryCanChangeText(value, filters))
        )
          continue;
        if (field === 'body') {
          let chunks = bodies.get(value);
          if (!chunks) {
            chunks = bodyRegions(value).map((piece) => ({
              piece,
              text:
                piece.start === 0 && piece.end === value.literalText.length
                  ? text
                  : normalizeText(value.literalText.slice(piece.start, piece.end), mode),
            }));
            bodies.set(value, chunks);
          }
          let pieceMatch = false;
          for (const part of chunks) {
            if (!fullMatch) break;
            if (!allowedPiece(part.piece, term.text, mode, filters)) continue;
            const count = occurrences(part.text, term.needles, 8 - body);
            if (!count) continue;
            pieceMatch = true;
            if (part.piece.kind === 'signature' || part.piece.kind === 'url') low = true;
            else if (part.piece.kind === 'quote') quoted = true;
            else body += count;
          }
          // An eligible phrase may span adjacent pieces, or become searchable after
          // normalization of a visible interval ending inside a composed character.
          if (!pieceMatch && chunks.length > 1) {
            const match = bodyMatches(
              value,
              [term],
              mode,
              filters,
              1,
              stored.content.normalizationVersion,
            );
            if (match.best?.priority === 0) body++;
            else if (match.best?.priority === 1) low = true;
            else if (match.best?.priority === 2) quoted = true;
          }
          continue;
        }
        fields.add(field);
        if (field === 'subject') {
          for (const needle of term.needles)
            bonus = Math.max(bonus, subjectBoundaryBonus(text, needle, subjectSegments));
        }
      }
      for (const field of term.romaji?.fields ?? []) {
        if (
          !fields.has(field) &&
          term.romaji &&
          matchesRomajiHeader(
            document,
            { ...term.romaji, fields: [field] },
            registered,
            term.personal,
          )
        )
          fields.add(field);
      }
      for (const alias of term.aliases)
        for (const field of aliasFields(document, term, targets, alias)) fields.add(field);
      if (term.field === 'reading') {
        const matches = (name: string) =>
          /\p{Script=Han}/u.test(name) && headerReading(document, name).includes(term.kanaNeedle);
        if (matches(document.subject)) fields.add('subject');
        if (
          !term.personal &&
          [document.fromValues, document.toValues].some((boxes) =>
            boxes.some((box) => matches(box.displayName ?? box.headerText)),
          )
        )
          fields.add('from');
      }
      const people =
        fields.has('from') ||
        fields.has('to') ||
        (contacts.length > 0 &&
          (termSearchesField(term, 'from', targets) || termSearchesField(term, 'to', targets)) &&
          (['from', 'to'] as const).some(
            (field) =>
              termSearchesField(term, field, targets) &&
              matchesContactTerm(stored, { ...term, field }, mode, contacts),
          ));
      score +=
        (fields.has('subject') ? 10 : 0) +
        (people ? 8 : 0) +
        (fields.has('attachment') ? 6 : 0) +
        (fields.has('file') ? 3 : 0) +
        bonus;
      if (body) score += Math.min(6, 3 + Math.log2(body));
      else if (low) score += 1.5;
      else if (quoted && !fields.size && !people) score++;
    }
    return score;
  };
}
