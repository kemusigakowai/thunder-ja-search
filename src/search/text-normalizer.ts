import type { SearchMode } from '../domain/models.js';
import { ADDITIONAL_GROUPS, foldAdditionalKanji, foldKanjiVariants } from './kanji-variants.js';

export { foldKanjiVariants } from './kanji-variants.js';
export const NORMALIZATION_VERSION = 4;

/** 同じ音のひらがなを持つカタカナと踊り字だけを変換する。 */
export function foldKana(text: string): string {
  return text.replace(/[ァ-ヶヽヾ]/gu, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

/** 既存の通常検索用索引で、一文字または二文字の読み方の組み合わせを探す。 */
export function lookupPostingKeys(gram: string, kana: boolean): readonly string[] {
  let keys = [''];
  for (const ch of gram) {
    const variants = ch === '~' ? '~〜' : ADDITIONAL_GROUPS.find((group) => group[0] === ch);
    const alternatives =
      kana && /[ぁ-ゖゝゞ]/u.test(ch)
        ? [ch, String.fromCharCode(ch.charCodeAt(0) + 0x60)]
        : Array.from(variants ?? ch);
    keys = keys.flatMap((prefix) => alternatives.map((ending) => prefix + ending));
  }
  return keys;
}

const latinEquivalents: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
  ħ: 'h',
};

export function normalizeForLegacyPostings(text: string): string {
  const folded = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‐‑‒–—―−]/gu, '-')
    .replace(/[‘’‚‛]/gu, "'")
    .replace(/[“”„‟]/gu, '"');
  // Only decompose Latin graphemes. Japanese voiced sounds retain their marks.
  const latin = folded.replace(
    /(?:[^\x00-\x7f](?<=\p{Script=Latin})|[a-z](?=\p{M}))\p{M}*/gu,
    (ch) =>
      ch
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/[ßæœøłđðþıħ]/gu, (key) => latinEquivalents[key] ?? key),
  );
  return foldKanjiVariants(latin);
}

export function normalizeForIndex(text: string): string {
  return normalizeForLegacyPostings(text).replace(/〜/gu, '~');
}

// v4 の保存値には U+301C が残る。追加漢字と同じ読み出し境界で新しい照合規則に合わせる。
export function foldStoredVariants(text: string): string {
  return foldAdditionalKanji(text.replace(/〜/gu, '~'));
}

/** ASCII letters/digits and Han needles survive normalization at a substring boundary. */
export function stableBodyNeedle(needle: string): boolean {
  return /^[a-z0-9\p{Script=Han}]+$/u.test(needle);
}

/** A normalized visible interval can end inside a composed character in the stored body.
 * Keep a searchable run that survives normalization with the surrounding text. */
export function bodyIndexNeedle(needle: string): string {
  if (stableBodyNeedle(needle)) return needle;
  let longest = '';
  // Sigma changes with surrounding cased letters. Conjoining jamo and combining marks
  // can merge across an edge. Other scripts still provide usable interior grams.
  const runs =
    /(?:(?![σς\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff])[\p{L}\p{N}\p{Extended_Pictographic} ._/@:~-])+/gu;
  for (const [run] of needle.matchAll(runs)) {
    const points = Array.from(run);
    const first = points[0] ?? '';
    const last = points.at(-1) ?? '';
    const safe = /[a-z0-9ぁ-ゖァ-ヶー\p{Script=Han}\u{1f300}-\u{1faff} ._/@:~-]/u;
    const start = safe.test(first) ? 0 : first.length;
    const mayCompose =
      /[わゐゑを]/u.test(last) ||
      (/[ぁ-ゖァ-ヶ]/u.test(last) &&
        ['\u3099', '\u309a'].some((mark) => (last + mark).normalize('NFC') !== last + mark));
    const end = !safe.test(last) || mayCompose ? run.length - last.length : run.length;
    if (end - start > longest.length) longest = run.slice(start, end);
  }
  return longest;
}

export function normalizeText(text: string, mode: SearchMode = 'normalized'): string {
  if (mode === 'literal') return text;
  const normalized = foldAdditionalKanji(normalizeForIndex(text));
  return mode === 'kana' ? foldKana(normalized) : normalized;
}
