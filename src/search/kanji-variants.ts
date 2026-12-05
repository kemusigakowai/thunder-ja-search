/** 通常検索で統一する明示的な対応表。各組の先頭を検索上の代表文字とする。 */
const BASE_GROUPS: readonly string[] = [
  '斎齋斉齊',
  '高髙',
  '崎﨑',
  '辺邊邉',
  '浜濱濵',
  '沢澤',
  '広廣',
  '国國',
  '徳德',
  '吉𠮷',
  '柳栁',
  '瀬瀨',
  '桜櫻',
  '真眞',
  '竜龍',
  '神神',
  '福福',
  '塚塚',
  '羽羽',
  '朗朗',
  '都都',
  '黒黑',
  '塩鹽',
];
// Version 3 postings retain the first set. Expand lookups for the additional forms.
export const ADDITIONAL_GROUPS = [
  '学學',
  '会會',
  '体體',
  '医醫',
  '実實',
  '発發',
  '応應',
  '栄榮',
  '駅驛',
  '礼禮',
  '寿壽',
  '関關',
  '条條',
  '万萬',
] as const;
export const KANJI_VARIANT_GROUPS = [...BASE_GROUPS, ...ADDITIONAL_GROUPS];
const additional = new Map<string, string>();
for (const group of ADDITIONAL_GROUPS)
  for (const other of group.slice(1)) additional.set(other, group.charAt(0));
const additionalPattern = new RegExp('[' + [...additional.keys()].join('') + ']', 'gu');
export function foldAdditionalKanji(text: string): string {
  return text.replace(additionalPattern, (ch) => additional.get(ch) ?? ch);
}
const replacements = new Map<string, string>();
for (const group of BASE_GROUPS) {
  const characters = Array.from(group);
  const canonical = characters[0];
  if (canonical !== undefined)
    for (const character of characters.slice(1)) replacements.set(character, canonical);
}
const pattern = new RegExp(`[${[...replacements.keys()].join('')}]`, 'gu');

/** 漢字の異体字と漢字直後の字体指定を統一する。絵文字の字体指定は保持する。 */
export function foldKanjiVariants(text: string): string {
  return text
    .replace(/(\p{Script=Han})[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]+/gu, '$1')
    .replace(pattern, (character) => replacements.get(character) ?? character);
}
