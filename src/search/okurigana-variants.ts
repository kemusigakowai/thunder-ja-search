import { MAX_VARIANT_EXPANSIONS } from '../domain/limits';
import type { SearchMode } from '../domain/models';
import { foldKana } from './text-normalizer';

export const OKURIGANA_GROUPS: readonly (readonly string[])[] = [
  ['申し込み', '申込み', '申込'],
  ['受け付け', '受付け', '受付'],
  ['手続き', '手続'],
  ['届け出', '届出'],
  ['問い合わせ', '問合せ', '問い合せ'],
  ['お問い合わせ', 'お問合せ', 'お問い合せ'],
  ['申し出', '申出'],
  ['申し入れ', '申入れ', '申入'],
  ['申し込み書', '申込み書', '申込書'],
  ['打ち合わせ', '打合せ', '打合わせ'],
  ['引き継ぎ', '引継ぎ', '引継'],
  ['折り返し', '折返し'],
  ['取り組み', '取組み', '取組'],
  ['話し合い', '話合い'],
  ['立ち会い', '立会い', '立会'],
  ['組み合わせ', '組合せ', '組み合せ'],
  ['突き合わせ', '突合せ', '突き合せ'],
  ['問い合わせ先', '問合せ先', '問い合せ先'],
  ['見積もり', '見積り', '見積'],
  ['振り込み', '振込み', '振込'],
  ['支払い', '支払'],
  ['売り上げ', '売上げ', '売上'],
  ['割り引き', '割引き', '割引'],
  ['立て替え', '立替え', '立替'],
  ['払い戻し', '払戻し', '払戻'],
  ['買い上げ', '買上げ', '買上'],
  ['値上がり', '値上り'],
  ['値下がり', '値下り'],
  ['差し引き', '差引き', '差引'],
  ['前払い', '前払'],
  ['後払い', '後払'],
  ['仮払い', '仮払'],
  ['締め切り', '締切り', '締切'],
  ['取り消し', '取消し', '取消'],
  ['取り扱い', '取扱い', '取扱'],
  ['切り替え', '切替え', '切替'],
  ['差し替え', '差替え', '差替'],
  ['書き換え', '書換え', '書換'],
  ['組み替え', '組替え', '組替'],
  ['繰り越し', '繰越し', '繰越'],
  ['繰り上げ', '繰上げ', '繰上'],
  ['繰り下げ', '繰下げ', '繰下'],
  ['取り下げ', '取下げ', '取下'],
  ['差し戻し', '差戻し', '差戻'],
  ['受け取り', '受取り', '受取'],
  ['受け渡し', '受渡し', '受渡'],
  ['引き渡し', '引渡し', '引渡'],
  ['取り寄せ', '取寄せ'],
  ['取り置き', '取置き'],
  ['送り状', '送状'],
  ['割り当て', '割当て', '割当'],
  ['受け入れ', '受入れ', '受入'],
  ['組み込み', '組込み', '組込'],
  ['書き込み', '書込み', '書込'],
  ['読み込み', '読込み', '読込'],
  ['絞り込み', '絞込み', '絞込'],
  ['持ち帰り', '持帰り'],
  ['持ち込み', '持込み', '持込'],
  ['立ち上げ', '立上げ', '立上'],
  ['仕上がり', '仕上り'],
  ['行き違い', '行違い'],
  ['食い違い', '食違い'],
  ['見落とし', '見落し'],
  ['聞き取り', '聞取り'],
  ['読み取り', '読取り'],
  ['買い取り', '買取り', '買取'],
  ['下取り', '下取'],
  ['取り決め', '取決め'],
  ['申し合わせ', '申合せ', '申合わせ'],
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

export function expandOkuriganaVariants(needle: string, mode: SearchMode): readonly string[] {
  if (mode === 'literal') return [needle];
  const { exact, byInitial } = mode === 'kana' ? kanaLookup : normalizedLookup;
  let group = exact.get(needle);
  let start = 0;
  let width = needle.length;
  if (!group) {
    // 複合語の候補が直積で増えないよう、最長一致の最初の1箇所だけを展開する。
    width = 0;
    for (let i = 0; i < needle.length; i++) {
      const bucket = byInitial.get(needle.charAt(i));
      if (!bucket) continue;
      for (const spelling of bucket) {
        if (spelling.length > width && needle.startsWith(spelling, i)) {
          start = i;
          width = spelling.length;
          group = exact.get(spelling);
        }
      }
    }
  }
  if (!group) return [needle];
  const prefix = needle.slice(0, start);
  const suffix = needle.slice(start + width);
  // prepareQuery は先頭を入力表記の代表値（PreparedTerm.needle）として使う。
  const result = new Set([needle]);
  for (const spelling of group) {
    result.add(prefix + spelling + suffix);
    if (result.size === MAX_VARIANT_EXPANSIONS) break;
  }
  return [...result];
}
