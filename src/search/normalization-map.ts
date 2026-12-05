import type { SearchMode } from '../domain/models';
import { normalizeText } from './text-normalizer.js';

export interface NormalizationRange {
  readonly startUtf16: number;
  readonly endUtf16: number;
}

export interface NormalizationMap {
  readonly normalizedText: string;
  readonly sourceRanges: readonly NormalizationRange[];
}

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });
// Each character is its own grapheme and normalizes to one UTF-16 unit inside such a run.
const simpleRun =
  /[\t\n\x20-\x7e\u3000-\u3002\u3008-\u3011\u3041-\u3096\u30a1-\u30fa\u30fc\u4e00-\u9fff\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]+/y;

/** Map only the requested normalized UTF-16 interval to original grapheme boundaries. */
export function mapNormalizationWindow(
  text: string,
  normalizedText: string,
  from: number,
  through: number,
  mode: SearchMode,
): readonly NormalizationRange[] | null {
  const ranges: NormalizationRange[] = [];
  let source = 0;
  let normalized = 0;
  while (source < text.length && normalized < through) {
    simpleRun.lastIndex = source;
    const run = simpleRun.exec(text);
    if (run) {
      // Keep the last base with a following combining mark, selector or joiner.
      const available = run[0].length - (simpleRun.lastIndex < text.length ? 1 : 0);
      const length = Math.min(available, through - normalized);
      if (length > 0) {
        const piece = normalizeText(text.slice(source, source + length), mode);
        if (piece.length === length) {
          if (!normalizedText.startsWith(piece, normalized)) return null;
          for (let i = Math.max(0, from - normalized); i < length; i++)
            ranges.push({ startUtf16: source + i, endUtf16: source + i + 1 });
          source += length;
          normalized += length;
          continue;
        }
      }
    }
    let window = 2048;
    let consumed = 0;
    while (consumed === 0) {
      const end = Math.min(text.length, source + window);
      for (const part of segmenter.segment(text.slice(source, end))) {
        const next = part.index + part.segment.length;
        // The last grapheme may continue beyond the slice.
        if (end < text.length && source + next === end) break;
        const piece = normalizeText(part.segment, mode);
        if (!normalizedText.startsWith(piece, normalized)) return null;
        for (let i = Math.max(0, from - normalized); i < piece.length; i++)
          ranges.push({ startUtf16: source + part.index, endUtf16: source + next });
        normalized += piece.length;
        consumed = next;
        if (consumed >= 1024 || normalized >= through) break;
      }
      window *= 2;
    }
    source += consumed;
  }
  return source < text.length || normalized === normalizedText.length ? ranges : null;
}

/** 正規化後の各UTF-16単位から元の書記素範囲への対応。全文と不一致ならnull。 */
export function buildNormalizationMap(
  text: string,
  throughUtf16 = Number.POSITIVE_INFINITY,
  mode: SearchMode = 'normalized',
): NormalizationMap | null {
  const normalizedText = normalizeText(text, mode);
  const sourceRanges = mapNormalizationWindow(text, normalizedText, 0, throughUtf16, mode);
  return sourceRanges ? { normalizedText, sourceRanges } : null;
}
