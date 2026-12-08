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
  '斎䶒齐',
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
  // 人名・地名で頻出の異体字・旧字体
  '島嶋嶌',
  '富冨',
  '峰峯',
  '淵渕',
  '恵惠',
  '穂穗',
  '弥彌',
  '寛寬',
  '聡聰',
  '遥遙',
  '滝瀧',
  '浅淺',
  '渋澁',
  '曽曾',
  '亀龜',
  '円圓',
  '鉄鐵',
  '蔵藏',
  '県縣',
  '縄繩',
  '豊豐',
  '静靜',
  // 学術・ビジネスで頻出の旧字体
  '験驗',
  '検檢',
  '経經',
  '済濟',
  '総總',
  '証證',
  '薬藥',
  '気氣',
  '数數',
  '画畫',
  '観觀',
  '楽樂',
  '様樣',
  '当當',
  '写寫',
  '営營',
  '労勞',
  '権權',
  '訳譯',
  '読讀',
  '価價',
  '対對',
  '図圖',
  '団團',
  '専專',
  '旧舊',
  '売賣',
  '変變',
  '伝傳',
  '続續',
  '転轉',
  '独獨',
  '満滿',
  '点點',
  '帰歸',
  '戦戰',
] as const;

const mergedGroups = new Map<string, string[]>();
for (const group of [...BASE_GROUPS, ...ADDITIONAL_GROUPS]) {
  const chars = Array.from(group);
  const canonical = chars[0];
  if (canonical === undefined) continue;
  const list = mergedGroups.get(canonical) ?? [canonical];
  for (const ch of chars.slice(1)) {
    if (!list.includes(ch)) list.push(ch);
  }
  mergedGroups.set(canonical, list);
}
export const KANJI_VARIANT_GROUPS: readonly string[] = [...mergedGroups.values()].map((chars) =>
  chars.join(''),
);

const additional = new Map<string, string>();
for (const group of ADDITIONAL_GROUPS) {
  const chars = Array.from(group);
  const canonical = chars[0];
  if (canonical === undefined) continue;
  for (const other of chars.slice(1)) additional.set(other, canonical);
}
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
