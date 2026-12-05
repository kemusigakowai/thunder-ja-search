/** 別の値との境界にはbigramを作らず、同じ集合に直接追加する。 */
export function addGrams(grams: Set<string>, text: string): void {
  let previous: string | null = null;
  for (const character of text) {
    grams.add(character);
    if (previous !== null) grams.add(previous + character);
    previous = character;
  }
}

export function generateGrams(text: string): readonly string[] {
  const grams = new Set<string>();
  addGrams(grams, text);
  return [...grams];
}

// Rank query keys only. Stored keys keep their existing format and order.
const frequentLatinPairs = new Set('th he in er an re on ht tt tp co om'.split(' '));
const likelyRare = /^(?:\p{Script=Han}{2}|\p{Script=Latin}\p{Nd}|\p{Nd}\p{Script=Latin})$/u;
const ordinaryPair =
  /^(?:\p{Script=Katakana}{2}|\p{Script=Latin}{2}|\p{Script=Han}[\p{Script=Hiragana}\p{Script=Katakana}]|[\p{Script=Hiragana}\p{Script=Katakana}]\p{Script=Han})$/u;

/** Smaller values are probed first while no posting sizes have been observed. */
export function lookupPriority(gram: string): number {
  if (likelyRare.test(gram)) return 0;
  if (ordinaryPair.test(gram) && !frequentLatinPairs.has(gram)) return 1;
  return 2;
}

/** 複数文字では、隣り合う二文字の組があれば各一文字の存在も分かる。 */
export function lookupGrams(text: string): readonly string[] {
  const pairs = new Set<string>();
  let previous = '';
  for (const ch of text) {
    if (previous) pairs.add(previous + ch);
    previous = ch;
  }
  if (!pairs.size) return previous ? [previous] : [];
  if (pairs.size === 1) return [...pairs];
  return [...pairs]
    .map((gram) => ({ gram, priority: lookupPriority(gram) }))
    .sort((a, b) => a.priority - b.priority)
    .map(({ gram }) => gram);
}
