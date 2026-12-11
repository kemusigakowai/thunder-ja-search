import type { HighlightRange, IndexedFieldValue, SearchMode } from '../domain/models';
import {
  allowedPiece,
  isUrlTerm,
  bodyRegions,
  eligibleBody,
  type BodyFilters,
} from './body-regions';
import { findHighlightRanges, highlightNormalized } from './highlight-ranges';
import { foldKana, foldStoredVariants, NORMALIZATION_VERSION } from './text-normalizer';

export interface BodyTerm {
  text: string;
  needles: readonly string[];
}
interface BodyMatch extends HighlightRange {
  priority: number;
}
export function bodyMatches(
  value: IndexedFieldValue,
  terms: readonly BodyTerm[],
  mode: SearchMode,
  filters: BodyFilters,
  limit: number,
  normalizationVersion: number,
) {
  const pieces = bodyRegions(value);
  let best: BodyMatch | undefined;
  let onlySignature = true;
  let hasDirectMatch = false;
  let truncated = false;
  const ranges: HighlightRange[] = [];
  for (const plain of [true, false]) {
    const group = terms.filter((t) => !isUrlTerm(t.text) === plain);
    const first = group[0];
    if (!first) continue;
    const sample = first.text;
    const needles = group.flatMap((t) => t.needles);
    const classify = (range: HighlightRange, index: number) => {
      const piece = pieces[index];
      const inside = piece && range.endUtf16 <= piece.end;
      const priority =
        inside && piece.kind === 'quote' ? 2 : inside && piece.kind !== 'normal' ? 1 : 0;
      if (
        !best ||
        priority < best.priority ||
        (priority === best.priority && range.startUtf16 < best.startUtf16)
      )
        best = { ...range, priority };
      for (let i = index; !hasDirectMatch && i < pieces.length; i++) {
        const part = pieces[i];
        if (!part || part.start >= range.endUtf16) break;
        hasDirectMatch = part.kind === 'normal' || (part.kind === 'url' && !part.noise);
      }
      onlySignature &&= !!inside && piece.kind === 'signature';
    };
    let fullNormalized: string | undefined;
    let index = 0;
    for (const span of eligibleBody(value, sample, mode, filters)) {
      const hits =
        normalizationVersion === NORMALIZATION_VERSION &&
        span.start === 0 &&
        span.end === value.literalText.length &&
        mode !== 'literal'
          ? highlightNormalized(
              value.literalText,
              (fullNormalized ??=
                mode === 'kana'
                  ? foldKana(foldStoredVariants(value.normalizedText))
                  : foldStoredVariants(value.normalizedText)),
              needles,
              mode,
              Infinity,
              true,
              limit + 1,
            )
          : findHighlightRanges(
              value.literalText.slice(span.start, span.end),
              needles,
              mode,
              Infinity,
              true,
              limit + 1,
            );
      for (const hit of hits) {
        const range = {
          startUtf16: span.start + hit.startUtf16,
          endUtf16: span.start + hit.endUtf16,
        };
        while (index < pieces.length - 1 && (pieces[index]?.end ?? Infinity) <= range.startUtf16)
          index++;
        classify(range, index);
        if (ranges.length < limit) ranges.push(range);
        else truncated = true;
      }
      // A long quoted prefix can fill the marker budget before a direct body match.
      if (hits.length > limit && (best?.priority !== 0 || !hasDirectMatch)) {
        for (const [i, piece] of pieces.entries()) {
          if (
            !allowedPiece(piece, sample, mode, filters) ||
            piece.start < span.start ||
            piece.end > span.end
          )
            continue;
          const hit = findHighlightRanges(
            value.literalText.slice(piece.start, piece.end),
            needles,
            mode,
            Infinity,
            true,
            1,
          )[0];
          if (hit)
            classify(
              { startUtf16: piece.start + hit.startUtf16, endUtf16: piece.start + hit.endUtf16 },
              i,
            );
          if (Number(best?.priority) === 0 && hasDirectMatch) break;
        }
      }
    }
  }
  const preferred = best as BodyMatch | undefined;
  if (
    preferred &&
    !ranges.some((r) => r.startUtf16 === preferred.startUtf16 && r.endUtf16 === preferred.endUtf16)
  ) {
    if (ranges.length === limit) ranges.pop();
    ranges.push({ startUtf16: preferred.startUtf16, endUtf16: preferred.endUtf16 });
  }
  ranges.sort((a, b) => a.startUtf16 - b.startUtf16 || b.endUtf16 - a.endUtf16);
  const merged: HighlightRange[] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r.startUtf16 < last.endUtf16)
      merged[merged.length - 1] = { ...last, endUtf16: Math.max(last.endUtf16, r.endUtf16) };
    else merged.push(r);
  }
  return { best: preferred, ranges: merged, truncated, onlySignature, hasDirectMatch };
}
