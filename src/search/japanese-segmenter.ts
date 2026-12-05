const japanese = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const word = /[\p{L}\p{N}_]/u;
let words: Intl.Segmenter | null | undefined;
function wordSegmenter(): Intl.Segmenter | null {
  if (words === undefined)
    words =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter('ja', { granularity: 'word' })
        : null;
  return words;
}

/** Score a subject only. A distant single hit never segments the whole of a long header. */
export function subjectBoundaryBonus(
  text: string,
  needle: string,
  cache?: Map<string, { needle: string; score: number }>,
): number {
  const first = needle ? text.indexOf(needle) : -1;
  if (first < 0) return 0;
  let bonus = 0;
  for (let i = first; i >= 0; i = text.indexOf(needle, i + needle.length)) {
    const end = i + needle.length;
    if (i <= 3 || (!word.test(text.charAt(i - 1)) && !word.test(text.charAt(end)))) {
      bonus = 3;
      break;
    }
  }
  if (!japanese.test(needle)) return bonus;
  // A following particle provides additional evidence where ICU admits either
  // interpretation of adjacent compounds (e.g. independent word vs. crossed join).
  const particle = /^[のをにはがとでへも]$/u;
  if (bonus && !particle.test(text.charAt(first + needle.length))) return bonus;
  const segmenter = wordSegmenter();
  if (!segmenter) return bonus;
  const from = Math.max(0, first - 32);
  let sample = text.length <= 256 ? text : text.slice(from, first + needle.length + 32);
  const offset = text.length <= 256 ? 0 : from;
  // An ASCII space ends the current Japanese word. A trailing ticket number
  // or date beyond this boundary cannot affect the preceding word breaks.
  const space = sample.indexOf(' ', first - offset + needle.length);
  if (space >= 0 && sample.indexOf(needle, first - offset + needle.length) < 0)
    sample = sample.slice(0, space);
  const cached = cache?.get(sample);
  if (cached?.needle === needle) return Math.max(bonus, cached.score);
  const segments = segmenter.segment(sample);
  let score = 0;
  for (let i = first - offset; i >= 0; i = sample.indexOf(needle, i + needle.length)) {
    const end = i + needle.length;
    const a = segments.containing(i),
      b = segments.containing(end - 1);
    if (a?.index !== i || !b || b.index + b.segment.length !== end) continue;
    const next = segments.containing(end);
    score = particle.test(next?.segment ?? '') ? 3.25 : 3;
    break;
  }
  if (cache && sample.length <= 256 && cache.size < 64) cache.set(sample, { needle, score });
  return Math.max(bonus, score);
}

export function snapToWordBoundary(
  text: string,
  offset: number,
  direction: 'start' | 'end',
  maxShift = 8,
  maxOffset = text.length,
): number {
  if (offset <= 0 || offset >= text.length || maxShift <= 0) return offset;
  // Include look-around outside the candidate range, so a cropped syllable at
  // an artificial window edge cannot become a word boundary.
  const from = Math.max(0, offset - maxShift - 16);
  const sample = text.slice(from, offset + maxShift + 16);
  if (!japanese.test(sample)) return offset;
  const segments = wordSegmenter()?.segment(sample);
  if (!segments) return offset;
  let nearest = offset,
    distance = maxShift + 1;
  for (const part of segments) {
    if (!part.isWordLike) continue;
    const boundary = from + part.index + (direction === 'start' ? 0 : part.segment.length);
    if (boundary > maxOffset) continue;
    const shift = Math.abs(boundary - offset);
    if (shift <= maxShift && (shift < distance || (shift === distance && direction === 'end'))) {
      nearest = boundary;
      distance = shift;
    }
  }
  return nearest;
}
