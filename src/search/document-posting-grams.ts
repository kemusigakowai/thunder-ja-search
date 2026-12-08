import type { StoredDocument } from '../domain/models';
import { getSearchValues } from './document-matcher';
import { bodySegments } from './quote-headers';
import { addGrams } from './gram-generator';
import { NORMALIZATION_VERSION, normalizeForLegacyPostings } from './text-normalizer';

/**
 * 文字境界をまたいで結合しない正規化。原文の部分文字列が、正規化後も
 * 部分文字列になる（例：半角「ｶﾞ」の中の「ｶ」）。原文そのものは索引に入れない。
 */
export function independentIndexText(text: string, cache = new Map<string, string>()): string {
  return text.replace(/\P{ASCII}+|[A-Z]+/gu, (run) => {
    if (run.charCodeAt(0) < 128) return run.toLowerCase();
    let result = '';
    for (const ch of run) {
      let folded = cache.get(ch);
      if (folded === undefined) {
        folded = normalizeForLegacyPostings(ch);
        cache.set(ch, folded);
      }
      result += folded;
    }
    return result;
  });
}

export function literalQuotedKey(gram: string): string {
  // Regular unigram/bigram keys are at most two code points long.
  return 'quote:' + gram;
}

/** 全フィールドをまとめ、同じ文書で重複する正規化済みgramは一度だけ保存する。 */
export function documentPostingGrams(stored: StoredDocument): readonly string[] {
  const grams = new Set<string>();
  const cache = new Map<string, string>();
  const literalQuotes = new Set<string>();
  for (const value of getSearchValues(stored)) {
    // 更新・削除時に旧 postings と同じキーを復元する。U+301C は新しい保存値だけでは区別できない。
    if (value.field === 'body' && value.quoteHeaderRanges?.length) {
      for (const part of bodySegments(value)) addGrams(grams, normalizeForLegacyPostings(part));
      addGrams(literalQuotes, independentIndexText(value.literalText, cache));
      continue;
    }
    const text =
      stored.content.normalizationVersion === NORMALIZATION_VERSION &&
      !value.literalText.includes('〜')
        ? value.normalizedText
        : normalizeForLegacyPostings(value.literalText);
    addGrams(grams, text);
    const independent = independentIndexText(value.literalText, cache);
    if (independent !== text) addGrams(grams, independent);
  }
  for (const gram of literalQuotes) if (!grams.has(gram)) grams.add(literalQuotedKey(gram));
  return [...grams];
}
