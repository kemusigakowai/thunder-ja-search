import { prepareHeaderMatches } from './header-matches';
import {
  matchingAliases,
  aliasFields,
  selectsAddressAlias,
  type CustomAlias,
} from './custom-alias';
import type {
  ContactRecord,
  HighlightRange,
  ParsedQuery,
  SearchMode,
  SearchField,
  StoredDocument,
} from '../domain/models';
import { termSearchesField } from './document-matcher';
import { headerReadings } from './readings';
import { prepareRomajiTerm } from './romaji';
import { findHighlightRanges } from './highlight-ranges';
export { findHighlightRanges } from './highlight-ranges';
import { bodyMatches, type BodyTerm } from './body-matches';
import { eligibleBody, isUrlTerm, type BodyFilters } from './body-regions';
import { snapToWordBoundary } from './japanese-segmenter';
import { includesNeedle, prepareQuery } from './prepared-query';
import { normalizeText } from './text-normalizer';

function boundary(text: string, index: number): number {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index;
}

/** Show up to two recipient labels, preferring the mailboxes responsible for a hit. */
export function recipientPresentation(
  stored: StoredDocument,
  mode: SearchMode,
  headers: ReturnType<typeof prepareHeaderMatches>,
) {
  const boxes = stored.document.toValues;
  const matches: { label: string; ranges: readonly HighlightRange[] }[] = [];
  const others: typeof matches = [];
  for (const box of boxes) {
    const terms = headers.mailboxNeedles(stored.document, 'to', box);
    const label = box.displayName || box.address || box.headerText;
    let chosen = label;
    let ranges = findHighlightRanges(label, terms, mode);
    if (!ranges.length && terms.length) {
      for (const value of [box.headerText, box.address]) {
        if (!value || value === label) continue;
        ranges = findHighlightRanges(value, terms, mode);
        if (ranges.length) {
          chosen = value;
          break;
        }
      }
    }
    if (ranges.length) {
      matches.push({ label: chosen, ranges });
      if (matches.length === 2) break;
    } else if (others.length < 2) others.push({ label, ranges });
  }
  const visible = matches.concat(others).slice(0, 2);
  let offset = 0;
  const toHighlights = visible
    .flatMap(({ label, ranges }) => {
      const base = offset;
      offset += label.length + 1;
      return ranges.map((r) => ({ startUtf16: base + r.startUtf16, endUtf16: base + r.endUtf16 }));
    })
    .slice(0, 128);
  const toText =
    visible.map((v) => v.label).join('、') +
    (boxes.length > 2 ? ' ほか' + (boxes.length - 2) + '件' : '');
  return { toText, toHighlights };
}

function bodySnippet(
  stored: StoredDocument,
  mode: SearchMode,
  terms: readonly BodyTerm[],
  filters: BodyFilters,
) {
  const bodies = stored.content.values.filter((v) => v.field === 'body');
  // Explicit URL terms may match tracking parameters. Other terms use the same
  // visible intervals as body matching, even for context surrounding a match.
  const contextTerm = terms.find((term) => isUrlTerm(term.text))?.text ?? '';
  let text = '';
  let contextStart = 0;
  let contextEnd = 0;
  let ranges: readonly HighlightRange[] = [];
  let priority = Infinity;
  let hit: HighlightRange | undefined;
  let onlySignature = true;
  let onlyIndirect = false;
  let hasDirectMatch = false;
  for (const value of bodies) {
    const result = bodyMatches(
      value,
      terms,
      mode,
      filters,
      16,
      stored.content.normalizationVersion,
    );
    onlySignature &&= result.onlySignature;
    onlyIndirect ||= result.best !== undefined;
    hasDirectMatch ||= result.hasDirectMatch;
    if (result.best && result.best.priority < priority) {
      const best = result.best;
      const span = eligibleBody(value, contextTerm, mode, filters).find(
        (span) => span.start <= best.startUtf16 && span.end >= best.endUtf16,
      );
      if (!span) continue;
      priority = best.priority;
      text = value.literalText;
      ranges = result.ranges;
      hit = best;
      contextStart = span.start;
      contextEnd = span.end;
    } else if (!text) {
      for (const span of eligibleBody(value, contextTerm, mode, filters)) {
        const candidate = value.literalText.slice(span.start, span.end);
        if (!candidate.trim()) continue;
        text = candidate;
        contextEnd = text.length;
        break;
      }
    }
  }
  let start = boundary(
    text,
    snapToWordBoundary(text, Math.max(0, (hit?.startUtf16 ?? 0) - 80), 'start'),
  );
  start = Math.max(contextStart, start);
  if (hit && hit.endUtf16 > start + 240) {
    // Give context space to the match itself before cropping a long phrase.
    start = Math.min(hit.startUtf16, hit.endUtf16 - 240);
    if (boundary(text, start) < start) start++;
  }
  const limit = boundary(text, Math.min(contextEnd, start + 240));
  const snapped = snapToWordBoundary(text, limit, 'end', 8, limit);
  let end = boundary(text, Math.min(limit, Math.max(hit?.endUtf16 ?? 0, snapped)));
  for (const range of ranges) {
    if (range.startUtf16 < end && range.endUtf16 > end) {
      end =
        range.endUtf16 <= limit
          ? range.endUtf16
          : range.startUtf16 === hit?.startUtf16
            ? limit
            : range.startUtf16;
      break;
    }
  }
  return {
    onlyIndirect: onlyIndirect && !hasDirectMatch,
    bodyRegion:
      priority === 2
        ? ('quote' as const)
        : priority === 1 && onlySignature
          ? ('signature' as const)
          : undefined,
    snippet: text.slice(start, end),
    snippetHighlights: ranges
      .filter((range) => range.startUtf16 >= start && range.startUtf16 < end)
      .map((range) => ({
        startUtf16: range.startUtf16 - start,
        endUtf16: Math.min(end, range.endUtf16) - start,
      })),
  };
}

/** 本文パートを連結せず、一致のあるパートの周辺を最大240 UTF-16単位で抜粋する。 */
export function createResultPresentation(
  stored: StoredDocument,
  query: ParsedQuery,
  mode: SearchMode,
  fromText: string,
  contacts: readonly ContactRecord[] = [],
  targets?: readonly SearchField[],
  romaji = false,
  includeSnippets = true,
  aliases: readonly CustomAlias[] = [],
  filters: BodyFilters = {},
  headers = prepareHeaderMatches(query, mode, contacts, targets, romaji, aliases),
  recipients = recipientPresentation(stored, mode, headers),
  classifyThreadMatch = false,
): {
  toText: string;
  toHighlights: readonly HighlightRange[];
  threadMatchKind?: 'direct' | 'indirect';
  bodyRegion?: 'quote' | 'signature';
  matchDetails: readonly string[];
  matchDetailHighlights: readonly (readonly HighlightRange[])[];
  snippet: string;
  snippetHighlights: readonly HighlightRange[];
  subjectHighlights: readonly HighlightRange[];
  fromHighlights: readonly HighlightRange[];
} {
  const terms = prepareQuery(query, mode)
    .filter((term) => !term.excluded)
    .map((term) => ({
      ...term,
      personal: selectsAddressAlias(term, mode, romaji, aliases),
      reading: romaji ? prepareRomajiTerm(term, mode, targets) : null,
    }));
  const subjectRanges = headers.subjectHighlights(stored.document);
  const from = headers.mailboxHeader(stored.document, 'from', stored.document.fromValues, ', ');
  const senderRanges = from.text === fromText ? from.ranges : [];
  const details = new Map<string, { prefix: string; value: string; needles: Set<string> }>();
  function addDetail(label: string, value: string, additions: readonly string[]): void {
    const prefix = label + '：';
    const text = prefix + value;
    const detail = details.get(text) ?? { prefix, value, needles: new Set<string>() };
    for (const needle of additions) detail.needles.add(needle);
    details.set(text, detail);
  }
  for (const term of terms) {
    for (const alias of matchingAliases(term, mode, Boolean(romaji), aliases)) {
      if (aliasFields(stored.document, term, targets, alias).length)
        addDetail('登録した別名（' + alias.target + '）', alias.reading, term.needles);
    }
    if (term.field === 'reading') {
      const needle = normalizeText(term.text, 'kana');
      const value = headerReadings(stored.document, term.personal).find((x) =>
        x.reading.includes(needle),
      );
      if (value) addDetail('推定読み（' + value.original + '）', value.reading, [needle]);
    }
    const includes = (text: string) => includesNeedle(normalizeText(text, mode), term.needles);
    if (termSearchesField(term, 'file', targets)) {
      const value = stored.content.values.find(
        (v) => v.field === 'file' && includes(v.literalText),
      );
      if (value) {
        const range = findHighlightRanges(value.literalText, term.needles, mode, 120)[0];
        const start = Math.max(0, (range?.startUtf16 ?? 0) - 30);
        addDetail(
          '添付本文（' + (value.sourceName ?? '添付ファイル') + '）',
          value.literalText.slice(start, start + 160),
          term.needles,
        );
      }
    }
    if (termSearchesField(term, 'attachment', targets)) {
      const file = stored.content.values.find(
        (value) => value.field === 'attachment' && includes(value.literalText),
      );
      if (file) addDetail('添付名', file.literalText, term.needles);
    }
    for (const [field, label, boxes] of [
      ['from', '差出人', stored.document.fromValues],
      ['to', '宛先', stored.document.toValues],
    ] as const) {
      if (!termSearchesField(term, field, targets)) continue;
      if (term.reading?.fields.includes(field)) {
        for (const box of boxes) {
          const name = box.displayName ?? box.headerText;
          for (const surface of headers.mailboxReadingSurfaces(
            stored.document,
            field,
            box,
            term.reading,
            term.personal,
          )) {
            const needle = normalizeText(surface, mode);
            if (field !== 'from' || !normalizeText(box.headerText, mode).includes(needle))
              addDetail(label, name, [needle]);
          }
        }
      }
      const mailbox = boxes.find((box) =>
        term.field === 'person' && term.needle.includes('@')
          ? box.address !== null && normalizeText(box.address, mode) === term.needle
          : [box.headerText, box.displayName, box.address].some(
              (value) => value !== null && includes(value),
            ),
      );
      if (mailbox && (field === 'to' || !includes(mailbox.headerText)))
        addDetail(
          label,
          [mailbox.headerText, mailbox.displayName, mailbox.address].find(
            (value) => value !== null && includes(value),
          ) ?? mailbox.headerText,
          term.needles,
        );
      for (const box of boxes) {
        const name =
          box.address && headers.contactHits.get(term.text)?.get(box.address.trim().toLowerCase());
        if (name) {
          addDetail(label + 'の連絡先', name + ' <' + box.address + '>', term.needles);
          break;
        }
      }
    }
  }
  const headerMatch =
    recipients.toHighlights.length > 0 ||
    details.size > 0 ||
    subjectRanges.length > 0 ||
    senderRanges.length > 0;
  const excerpt =
    !includeSnippets && headerMatch
      ? { snippet: '', snippetHighlights: [], bodyRegion: undefined, onlyIndirect: false }
      : bodySnippet(
          stored,
          mode,
          terms.filter((t) => termSearchesField(t, 'body', targets)),
          filters,
        );
  return {
    toText: recipients.toText,
    toHighlights: recipients.toHighlights,
    matchDetails: [...details.keys()],
    matchDetailHighlights: [...details.values()].map(({ prefix, value, needles }) =>
      findHighlightRanges(value, [...needles], mode).map((r) => ({
        startUtf16: prefix.length + r.startUtf16,
        endUtf16: prefix.length + r.endUtf16,
      })),
    ),

    ...(classifyThreadMatch
      ? {
          threadMatchKind:
            !headerMatch && excerpt.onlyIndirect ? ('indirect' as const) : ('direct' as const),
        }
      : {}),
    snippet: includeSnippets ? excerpt.snippet : '',
    snippetHighlights: includeSnippets ? excerpt.snippetHighlights : [],
    ...(!headerMatch && excerpt.bodyRegion ? { bodyRegion: excerpt.bodyRegion } : {}),
    subjectHighlights: subjectRanges,
    fromHighlights: senderRanges,
  };
}
