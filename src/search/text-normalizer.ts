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

export function normalizeText(text: string, mode: SearchMode = 'normalized'): string {
  if (mode === 'literal') return text;
  const normalized = foldAdditionalKanji(normalizeForIndex(text));
  return mode === 'kana' ? foldKana(normalized) : normalized;
}
