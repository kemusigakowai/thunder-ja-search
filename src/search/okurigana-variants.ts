import businessSpellings from './business-spellings.json';
import { MAX_VARIANT_EXPANSIONS } from '../domain/limits';
import type { SearchMode } from '../domain/models';
import { foldKana } from './text-normalizer';

export const OKURIGANA_GROUPS: readonly (readonly string[])[] = [
  ...Object.values(businessSpellings),
  // 前段の NFKC が ㈱・㈲ を (株)・(有) にするため、括弧付きの表記だけを登録する。
  // (同) は「同上」の略にもなるため合同会社へは展開しない。
  ['株式会社', '(株)'],
  ['有限会社', '(有)'],
  ['一般社団法人', '(一社)'],
  ['公益社団法人', '(公社)'],
  ['一般財団法人', '(一財)'],
  ['公益財団法人', '(公財)'],
];

/** カタカナ語尾の長音（ー）ゆれ・定番外来語ゆれ（normalized / kana 両モード対応）。 */
export const KATAKANA_VARIANT_GROUPS: readonly (readonly string[])[] = [
  ['サーバー', 'サーバ'],
  ['ユーザー', 'ユーザ'],
  ['フォルダー', 'フォルダ'],
  ['コンピューター', 'コンピュータ'],
  ['プリンター', 'プリンタ'],
  ['ブラウザー', 'ブラウザ'],
  ['マネージャー', 'マネージャ'],
  ['カレンダー', 'カレンダ'],
  ['センター', 'センタ'],
  ['メーカー', 'メーカ'],
  ['メンバー', 'メンバ'],
  ['モニター', 'モニタ'],
  ['パラメーター', 'パラメータ'],
  ['フィルター', 'フィルタ'],
  ['ヘッダー', 'ヘッダ'],
  ['ドライバー', 'ドライバ'],
  ['ベンダー', 'ベンダ'],
  ['リーダー', 'リーダ'],
  ['レイヤー', 'レイヤ'],
  ['ライター', 'ライタ'],
  ['カウンター', 'カウンタ'],
  ['ルーター', 'ルータ'],
  ['アダプター', 'アダプタ'],
  ['バッテリー', 'バッテリ'],
  ['メモリー', 'メモリ'],
  ['カテゴリー', 'カテゴリ'],
  ['セキュリティー', 'セキュリティ'],
  ['ディレクトリー', 'ディレクトリ'],
  ['ライブラリー', 'ライブラリ'],
  ['アクセサリー', 'アクセサリ'],
  ['ウイルス', 'ウィルス'],
  ['バイオリン', 'ヴァイオリン'],
];

interface VariantLookup {
  readonly exact: Map<string, readonly string[]>;
  readonly byInitial: Map<string, string[]>;
}

function buildLookup(groups: readonly (readonly string[])[]): VariantLookup {
  const exact = new Map<string, readonly string[]>();
  const byInitial = new Map<string, string[]>();
  for (const group of groups) {
    for (const spelling of group) {
      exact.set(spelling, group);
      const initial = spelling.charAt(0);
      const bucket = byInitial.get(initial) ?? [];
      bucket.push(spelling);
      byInitial.set(initial, bucket);
    }
  }
  return { exact, byInitial };
}

const normalizedLookup = buildLookup([...OKURIGANA_GROUPS, ...KATAKANA_VARIANT_GROUPS]);
const kanaLookup = buildLookup([
  ...OKURIGANA_GROUPS,
  ...KATAKANA_VARIANT_GROUPS.map((group) => group.map((spelling) => foldKana(spelling))),
]);

interface VariantSite {
  start: number;
  end: number;
  options: readonly string[];
}
function longestFirst(a: VariantSite, b: VariantSite): number {
  return b.end - b.start - (a.end - a.start) || a.start - b.start;
}

// source is normalized for width and kanji, but still distinguishes katakana from hiragana.
export function expandOkuriganaVariants(source: string, mode: SearchMode): readonly string[] {
  if (mode === 'literal') return [source];
  const needle = mode === 'kana' ? foldKana(source) : source;
  const { exact, byInitial } = mode === 'kana' ? kanaLookup : normalizedLookup;
  const matches: VariantSite[] = [];
  for (let i = 0; i < needle.length; i++) {
    for (const spelling of byInitial.get(needle.charAt(i)) ?? []) {
      if (!needle.startsWith(spelling, i)) continue;
      const group = exact.get(spelling);
      if (group) matches.push({ start: i, end: i + spelling.length, options: group });
    }
  }
  const hasKatakana = /[ァ-ヶ]/u.test(source);
  if (!matches.length && !hasKatakana) return [needle];

  const occupied = new Uint8Array(needle.length);
  const sites = matches.sort(longestFirst).filter(({ start, end }) => {
    if (occupied.subarray(start, end).includes(1)) return false;
    occupied.fill(1, start, end);
    return true;
  });
  if (hasKatakana) {
    for (const run of source.matchAll(/[ァ-ヶー]+/gu)) {
      const end = run.index + run[0].length;
      // A known stem inside a compound owns its spelling. Only the remaining tail is generic.
      const start = run.index + occupied.subarray(run.index, end).lastIndexOf(1) + 1;
      const tail = source.slice(start, end);
      const stem = tail.replace(/ー$/u, '');
      if (
        stem.length < 3 ||
        !/[アァカガサザタダナハバパマヤャラワイィキギシジチヂニヒビピミリヰエェケゲセゼテデネヘベペメレヱ]$/u.test(
          stem,
        )
      )
        continue;
      const spelling = needle.slice(start, end);
      sites.push({
        start,
        end,
        options: [tail === stem ? spelling + 'ー' : spelling.slice(0, -1)],
      });
    }
  }

  let count = 1;
  const selected: VariantSite[] = [];
  for (const site of sites.sort(longestFirst)) {
    const original = needle.slice(site.start, site.end);
    const options = [
      original,
      ...site.options.filter(
        (option) =>
          option !== original && !(site.end === needle.length && option === original + 'ー'),
      ),
    ];
    if (options.length < 2 || count * options.length > MAX_VARIANT_EXPANSIONS) continue;
    count *= options.length;
    selected.push({ ...site, options });
  }
  // Replacing from the right keeps all remaining offsets in the original coordinate space.
  let results = [needle];
  for (const { start, end, options } of selected.sort((a, b) => b.start - a.start)) {
    results = results.flatMap((word) =>
      options.map((option) => word.slice(0, start) + option + word.slice(end)),
    );
  }
  return results;
}
