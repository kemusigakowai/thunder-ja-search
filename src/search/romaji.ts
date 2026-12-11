import type {
  DocumentRecord,
  ParsedQuery,
  SearchField,
  SearchMode,
  SearchTerm,
} from '../domain/models';
import { headerReading } from './readings';

const syllables = new Map<string, string>();
const endings = new Map<string, Set<string>>();
for (const [prefix, kana] of Object.entries({
  '': 'あいうえお',
  k: 'かきくけこ',
  g: 'がぎぐげご',
  s: 'さしすせそ',
  z: 'ざじずぜぞ',
  t: 'たちつてと',
  d: 'だぢづでど',
  n: 'なにぬねの',
  h: 'はひふへほ',
  b: 'ばびぶべぼ',
  p: 'ぱぴぷぺぽ',
  m: 'まみむめも',
  r: 'らりるれろ',
})) {
  Array.from(kana).forEach((value, i) => syllables.set(prefix + 'aiueo'.charAt(i), value));
}
for (const [prefix, kana] of Object.entries({
  ky: 'き',
  gy: 'ぎ',
  sy: 'し',
  sh: 'し',
  zy: 'じ',
  jy: 'じ',
  j: 'じ',
  ty: 'ち',
  ch: 'ち',
  dy: 'ぢ',
  ny: 'に',
  hy: 'ひ',
  by: 'び',
  py: 'ぴ',
  my: 'み',
  ry: 'り',
})) {
  for (const [vowel, small] of [
    ['a', 'ゃ'],
    ['u', 'ゅ'],
    ['o', 'ょ'],
  ] as const)
    syllables.set(prefix + vowel, kana + small);
}
for (const [roman, kana] of Object.entries({
  shi: 'し',
  chi: 'ち',
  tsu: 'つ',
  fu: 'ふ',
  ji: 'じ',
  ya: 'や',
  yu: 'ゆ',
  yo: 'よ',
  wa: 'わ',
  wo: 'を',
  fa: 'ふぁ',
  fi: 'ふぃ',
  fe: 'ふぇ',
  fo: 'ふぉ',
  she: 'しぇ',
  che: 'ちぇ',
  je: 'じぇ',
}))
  syllables.set(roman, kana);
for (const [roman, kana] of syllables) {
  for (let i = 1; i < roman.length; i++) {
    const stem = roman.slice(0, i);
    const values = endings.get(stem) ?? new Set<string>();
    values.add(kana);
    endings.set(stem, values);
  }
}

// These loanword syllables must be typed in full: accepting "th" as an incremental
// ending would also bypass the text index for English words.
const loanSyllables = new Map(
  Object.entries({
    thi: 'てぃ',
    dhi: 'でぃ',
    tsa: 'つぁ',
    tsi: 'つぃ',
    tse: 'つぇ',
    tso: 'つぉ',
  }),
);

/** 展開対象の英字だけをかなの照合式に変換し、対象外の語はnullを返す。式には固定のかなだけを使う。 */
export function romajiPattern(word: string): RegExp | null {
  if (
    !/^[A-Za-z]+(?:-[A-Za-z]+)*-?$/u.test(word) ||
    word.replaceAll('-', '').length < 3 ||
    word === word.toUpperCase()
  )
    return null;
  const input = word.toLowerCase();
  let kana = '';
  let index = 0;
  let allowPartial = true;
  while (index < input.length) {
    const ch = input.charAt(index);
    const next = input.charAt(index + 1);
    if (ch === '-') {
      if (!/[aiueo]/u.test(input.charAt(index - 1))) return null;
      kana += 'ー';
      index++;
      continue;
    }
    if (ch === 'n' && next === 'n') {
      kana += 'ん';
      index += /[aiueoy]/.test(input.charAt(index + 2)) ? 1 : 2;
      continue;
    }
    if (ch === 'n' && (!next || !/[aiueoy]/.test(next))) {
      if (!next && !allowPartial) return null;
      if (!next && kana.length >= 2) return new RegExp(kana + '(?:ん|な|に|ぬ|ね|の)');
      kana += 'ん';
      index++;
      continue;
    }
    if (next && ch === next && !/[aiueo]/.test(ch)) {
      if (ch === 'm') allowPartial = false; // e.g. summer
      kana += 'っ';
      index++;
      continue;
    }
    let matched = false;
    for (let size = Math.min(3, input.length - index); size >= 1; size--) {
      const roman = input.slice(index, index + size);
      const loan = loanSyllables.get(roman);
      const value = loan ?? syllables.get(roman);
      if (value !== undefined) {
        if (loan) allowPartial = false;
        kana += value;
        index += size;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    const suffix = endings.get(input.slice(index));
    return allowPartial && kana.length >= 2 && suffix
      ? new RegExp(kana + '(?:' + Array.from(suffix).join('|') + ')')
      : null;
  }
  return new RegExp(kana);
}

type HeaderField = 'subject' | 'from' | 'to';
/** 読みで照合するヘッダー項目と、語句から一度だけ作成した照合式。 */
export interface RomajiTerm {
  readonly pattern: RegExp;
  readonly fields: readonly HeaderField[];
}
/** 語句の明示フィールド・一般検索の対象・原文モードを考慮して展開の有無を決める。 */
export function prepareRomajiTerm(
  term: SearchTerm,
  mode: SearchMode,
  targets?: readonly SearchField[],
): RomajiTerm | null {
  if (mode === 'literal') return null;
  const fields = (['subject', 'from', 'to'] as const).filter((field) =>
    term.field === null
      ? !targets || targets.includes(field)
      : term.field === 'person'
        ? field !== 'subject'
        : term.field === field,
  );
  const pattern = fields.length ? romajiPattern(term.text) : null;
  return pattern ? { pattern, fields } : null;
}

export function hasRomajiTerms(
  query: ParsedQuery,
  mode: SearchMode,
  targets?: readonly SearchField[],
): boolean {
  return query.terms.some((term) => prepareRomajiTerm(term, mode, targets) !== null);
}

/** 件名・個々の人名ごとに読みを照合し、値をまたぐ偽一致を防ぐ。 */
export function matchesRomajiHeader(
  document: DocumentRecord,
  term: RomajiTerm,
  registered?: ReadonlySet<string>,
  explicitAddressReading = false,
): boolean {
  return term.fields.some((field) => {
    if (field === 'subject') return term.pattern.test(headerReading(document, document.subject));
    if (explicitAddressReading) return false;
    const boxes = field === 'from' ? document.fromValues : document.toValues;
    return boxes.some(
      (box) =>
        !(box.address && registered?.has(box.address.trim().toLowerCase())) &&
        term.pattern.test(headerReading(document, box.displayName ?? box.headerText)),
    );
  });
}
