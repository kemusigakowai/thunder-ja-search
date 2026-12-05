import type { HighlightRange, SearchMode } from '../domain/models';
import { mapNormalizationWindow } from './normalization-map';
import { normalizeText } from './text-normalizer';
/** Yield the first distinct ranges in reading order without materializing every hit. */
function firstPositions(text: string, needles: readonly string[], limit: number): HighlightRange[] {
  const pending = [...new Set(needles)].filter(Boolean).map((needle) => ({
    needle,
    at: text.indexOf(needle),
  }));
  const ranges: HighlightRange[] = [];
  for (;;) {
    let next: (typeof pending)[number] | undefined;
    for (const item of pending) {
      if (item.at >= 0 && (!next || item.at < next.at)) next = item;
    }
    if (!next) return ranges;
    const end = next.at + next.needle.length;
    const last = ranges.at(-1);
    if (last && next.at < last.endUtf16) {
      if (last.endUtf16 < end) ranges[ranges.length - 1] = { ...last, endUtf16: end };
    } else {
      if (ranges.length >= limit) return ranges;
      ranges.push({ startUtf16: next.at, endUtf16: end });
    }
    next.at = text.indexOf(next.needle, end);
  }
}

/** 原文上の範囲を返す。位置の復元に失敗した場合もヒット自体は変更しない。 */
export function findHighlightRanges(
  text: string,
  needles: readonly string[],
  mode: SearchMode,
  spanUtf16 = Number.POSITIVE_INFINITY,
  allMatches = false,
  maxMatches = Infinity,
): readonly HighlightRange[] {
  if (!needles.some((needle) => needle.length > 0)) return [];
  return highlightNormalized(
    text,
    normalizeText(text, mode),
    needles,
    mode,
    spanUtf16,
    allMatches,
    maxMatches,
  );
}

export function highlightNormalized(
  text: string,
  normalized: string,
  needles: readonly string[],
  mode: SearchMode,
  spanUtf16: number,
  allMatches = false,
  maxMatches = Infinity,
  positionBudget = maxMatches,
): readonly HighlightRange[] {
  const bounded = Number.isFinite(maxMatches);
  const positions = bounded ? firstPositions(normalized, needles, positionBudget) : [];
  if (!bounded)
    for (const needle of needles) {
      if (!needle) continue;
      let start = 0;
      for (let count = 0; count < (allMatches ? Infinity : 8); count++) {
        const found = normalized.indexOf(needle, start);
        if (found < 0) break;
        positions.push({ startUtf16: found, endUtf16: found + needle.length });
        start = found + Math.max(1, needle.length);
      }
    }
  if (positions.length === 0) return [];
  // Every character in this set folds independently to one UTF-16 unit, including
  // full-width punctuation. Expansions, combining marks and selectors use the source map.
  const direct =
    mode === 'literal' ||
    normalized === text ||
    (normalized.length === text.length &&
      /^[\t\n\r\x20-\x7e\u3000-\u3002\u3008-\u3011\u3041-\u3096\u30a1-\u30fa\u30fc\u4e00-\u9fff\uff01-\uff5e]+$/u.test(
        text,
      ));
  positions.sort((a, b) => a.startUtf16 - b.startUtf16 || a.endUtf16 - b.endUtf16);
  const first = positions[0];
  const visible = allMatches
    ? positions
    : positions
        .filter((range) => first !== undefined && range.startUtf16 <= first.startUtf16 + spanUtf16)
        .slice(0, 128);
  const through = visible.reduce((end, range) => Math.max(end, range.endUtf16), 0);
  const from = visible[0]?.startUtf16 ?? 0;
  const map = direct ? null : mapNormalizationWindow(text, normalized, from, through, mode);
  if (!direct && map === null) return [];
  const ranges = visible
    .flatMap((range) => {
      if (direct) return [range];
      const first = map?.[range.startUtf16 - from];
      const last = map?.[range.endUtf16 - 1 - from];
      return first && last ? [{ startUtf16: first.startUtf16, endUtf16: last.endUtf16 }] : [];
    })
    .sort((a, b) => a.startUtf16 - b.startUtf16 || a.endUtf16 - b.endUtf16);
  const merged: HighlightRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (
      last &&
      (range.startUtf16 < last.endUtf16 || (!allMatches && range.startUtf16 === last.endUtf16))
    )
      merged[merged.length - 1] = {
        startUtf16: last.startUtf16,
        endUtf16: Math.max(last.endUtf16, range.endUtf16),
      };
    else merged.push(range);
  }
  // A ligature can map several normalized matches onto one original grapheme.
  if (bounded && !direct && positions.length === positionBudget && merged.length < maxMatches) {
    return highlightNormalized(
      text,
      normalized,
      needles,
      mode,
      spanUtf16,
      allMatches,
      maxMatches,
      positionBudget * 2,
    );
  }
  return bounded ? merged.slice(0, maxMatches) : merged;
}
