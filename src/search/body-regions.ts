import { bodyUrls } from './body-urls';
import type { IndexedFieldValue, SearchFilters, SearchMode } from '../domain/models';
import { bodyHeaderRanges, mergeHeaderRanges } from './quote-headers';

export type BodyFilters = Pick<SearchFilters, 'excludeQuotes' | 'excludeSignatures'>;
type RegionKind = 'normal' | 'url' | 'signature' | 'quote';
export interface BodyPiece {
  start: number;
  end: number;
  kind: RegionKind;
  noise: boolean;
  header: boolean;
  signature: boolean;
}
interface BaseBodyRanges {
  readonly quotes: readonly number[];
  readonly headers: readonly number[];
  readonly urls: readonly number[];
  readonly noise: readonly number[];
}
const cache = new WeakMap<IndexedFieldValue, BodyPiece[]>();
const matchCache = new WeakMap<IndexedFieldValue, BodyPiece[]>();
const baseCache = new WeakMap<IndexedFieldValue, BaseBodyRanges>();

// Horizontal rules in Japanese mail clients may contain full-width, box-drawing,
// or typographic dashes. Match a whole line, keeping offsets in the original text.
const ruleLine =
  /^[\t \u3000]*((?:>[\t \u3000]*)*)(?:(-{3,5})[\t \u3000]*|(?:[\p{Dash_Punctuation}−=＝ー─━_*＊~〜～][\t \u3000]*){6,})\r?$/gmu;

function hasContactDetails(text: string): boolean {
  return (
    /^(?:tel(?:ephone)?|fax|phone|電話(?:番号)?|携帯(?:電話)?)\s*[.:：]?\s*[+(\d]/iu.test(text) ||
    /^(?:(?:e[-‐‑–]?mail|mail|メール(?:アドレス)?)\s*[:：]?\s*)?<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/iu.test(
      text,
    ) ||
    /^〒\s*\d/u.test(text)
  );
}

const corporateForm =
  /株式会社|有限会社|合同会社|(?:一般|公益)(?:社団|財団)法人|\((?:株|有|一社|公社|一財|公財)\)/u;
const corporateLine = new RegExp(
  '^(?:' + corporateForm.source + ')|(?:' + corporateForm.source + ')$',
  'u',
);

function signatureLine(line: string): boolean {
  const text = line.normalize('NFKC').trim();
  return corporateLine.test(text) || /^https?:\/\/\S+$/iu.test(text) || hasContactDetails(text);
}

function enclosedContactCard(block: string, depth: number, shortRule: boolean): boolean {
  const lines = block.trim().split(/\r?\n/u, 26);
  if (lines.length >= 26) return false;
  let contact = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const prefix = line.match(/^[\t \u3000>]+/u)?.[0] ?? '';
    if (prefix.split('>').length - 1 !== depth) return false;
    const content = line.slice(prefix.length);
    // A normal paragraph mentioning an address or telephone number stays searchable.
    if (/[。！？]/u.test(content)) return false;
    const normalized = content.normalize('NFKC').trim();
    contact ||= hasContactDetails(normalized) || (!shortRule && corporateLine.test(normalized));
  }
  return contact;
}

/** Identify closed signature blocks anywhere in a thread, including quoted copies. */
function fencedSignatures(text: string): number[] {
  const ranges: number[] = [];
  let previous:
    { start: number; end: number; depth: number; shortRule: string | undefined } | undefined;
  for (const rule of text.matchAll(ruleLine)) {
    const depth = (rule[1] ?? '').split('>').length - 1;
    if (
      previous?.depth === depth &&
      previous.shortRule === rule[2] &&
      rule.index - previous.end <= 8192 &&
      enclosedContactCard(text.slice(previous.end, rule.index), depth, !!rule[2])
    ) {
      ranges.push(previous.start, rule.index + rule[0].length);
    }
    // A shared rule can close one contact card and open the next.
    previous = { start: rule.index, end: rule.index + rule[0].length, depth, shortRule: rule[2] };
  }
  return ranges;
}

/** Detect a trailing signature without a closing rule in an unquoted section. */
function signatureStart(text: string, blockStart: number, blockEnd: number): number | undefined {
  const tail = text.slice(blockStart, blockEnd).trimEnd();
  let start = tail.length;
  for (let i = 0; i < 25 && start > 0; i++) start = tail.lastIndexOf('\n', start - 2) + 1;
  const lastLines = tail.slice(start);
  for (const match of lastLines.matchAll(/^-- ?\r?$/gmu)) {
    // 段落間の「--」を署名の開始とみなすと、それ以降の本文まで除外してしまう。
    if (start + match.index >= tail.length / 2) return blockStart + start + match.index;
  }
  // An ordinary section bounded by two rules should not consume the rest of
  // the reply, even when it mentions contact information in the prose.
  // A short Markdown-style rule only identifies a signature when paired.
  const lastRule = Array.from(lastLines.matchAll(ruleLine))
    .filter((match) => !match[2])
    .at(-1);
  if (lastRule && lastRule.index !== undefined) {
    const after = lastLines.slice(lastRule.index + lastRule[0].length).trim();
    if (after && after.split(/\r?\n/u, 8).some(signatureLine) && !/[。！？]/u.test(after))
      return blockStart + start + lastRule.index;
  }
  return undefined;
}

function urlRanges(text: string): { urls: number[]; noise: number[] } {
  const urls: number[] = [];
  const noise: number[] = [];
  if (!text.includes('://')) return { urls, noise };
  for (const { text: url, start: at, end } of bodyUrls(text)) {
    urls.push(at, end);
    const delimiter = url.search(/[?#]/u);
    const path = url.slice(0, delimiter < 0 ? undefined : delimiter);
    const slash = path.indexOf('/', path.indexOf('//') + 2);
    // 署名付きURLの長い英数字やクエリに含まれる語は、URLを探すときだけ一致させる。
    if (slash >= 0)
      for (const token of path.slice(slash).matchAll(/\/([a-z\d]{24,})(?=\/|$)/giu)) {
        if (/[a-z]/iu.test(token[0]) && /\d/u.test(token[0]))
          noise.push(at + slash + token.index + 1, at + slash + token.index + token[0].length);
      }
    if (delimiter >= 0) noise.push(at + delimiter, at + url.length);
  }
  return { urls, noise };
}

function buildPieces(
  textLength: number,
  quotes: readonly number[],
  headers: readonly number[],
  signature: readonly number[],
  urls: readonly number[],
  noise: readonly number[],
): BodyPiece[] {
  const boundSet = new Set<number>([0, textLength]);
  for (const b of quotes) boundSet.add(b);
  for (const b of headers) boundSet.add(b);
  for (const b of signature) boundSet.add(b);
  for (const b of urls) boundSet.add(b);
  for (const b of noise) boundSet.add(b);
  const bounds = [...boundSet].sort((a, b) => a - b);
  let qi = 0,
    hi = 0,
    si = 0,
    ui = 0,
    ni = 0;
  const pieces: BodyPiece[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const start = bounds[i - 1],
      end = bounds[i];
    if (start === undefined || end === undefined) continue;
    while (qi < quotes.length && (quotes[qi + 1] ?? Infinity) <= start) qi += 2;
    while (hi < headers.length && (headers[hi + 1] ?? Infinity) <= start) hi += 2;
    while (si < signature.length && (signature[si + 1] ?? Infinity) <= start) si += 2;
    while (ui < urls.length && (urls[ui + 1] ?? Infinity) <= start) ui += 2;
    while (ni < noise.length && (noise[ni + 1] ?? Infinity) <= start) ni += 2;
    const quote = (quotes[qi] ?? Infinity) <= start;
    const header = (headers[hi] ?? Infinity) <= start;
    const sig = (signature[si] ?? Infinity) <= start;
    const url = (urls[ui] ?? Infinity) <= start;
    const noisy = (noise[ni] ?? Infinity) <= start;
    pieces.push({
      start,
      end,
      kind: quote || header ? 'quote' : sig ? 'signature' : url ? 'url' : 'normal',
      noise: noisy,
      header,
      signature: sig,
    });
  }
  return pieces;
}

function quotedLineRanges(text: string): number[] {
  if (!text.includes('>')) return [];
  const lines: number[] = [];
  for (const match of text.matchAll(/^[ \t]*>[^\r\n]*/gmu)) {
    lines.push(match.index, match.index + match[0].length);
  }
  return lines;
}

function baseBodyRanges(value: IndexedFieldValue): BaseBodyRanges {
  const cached = baseCache.get(value);
  if (cached) return cached;
  const text = value.literalText;
  const lines = quotedLineRanges(text);
  const headers = bodyHeaderRanges(value);
  const quotes = mergeHeaderRanges(value.quoteBodyRanges ?? [], mergeHeaderRanges(headers, lines));
  const { urls, noise } = urlRanges(text);
  const result = { quotes, headers, urls, noise };
  baseCache.set(value, result);
  return result;
}

export function bodyRegions(value: IndexedFieldValue): BodyPiece[] {
  const cached = cache.get(value);
  if (cached) return cached;
  const text = value.literalText;
  const { quotes, headers, urls, noise } = baseBodyRanges(value);
  const enclosed = fencedSignatures(text);
  const boundaries = enclosed.length ? mergeHeaderRanges(quotes, enclosed) : quotes;
  const trailing: number[] = [];
  let blockStart = 0;
  for (let i = 0; i <= boundaries.length; i += 2) {
    const blockEnd = boundaries[i] ?? text.length;
    if (blockEnd > blockStart) {
      const at = signatureStart(text, blockStart, blockEnd);
      if (at !== undefined) trailing.push(at, blockEnd);
    }
    blockStart = boundaries[i + 1] ?? text.length;
  }
  const signature = mergeHeaderRanges(enclosed, trailing);
  const pieces = buildPieces(text.length, quotes, headers, signature, urls, noise);
  cache.set(value, pieces);
  return pieces;
}

/** Fast path for matching when signature exclusion is not requested. */
function matchBodyRegions(value: IndexedFieldValue): BodyPiece[] {
  const full = cache.get(value);
  if (full) return full;
  const cached = matchCache.get(value);
  if (cached) return cached;
  const { quotes, headers, urls, noise } = baseBodyRanges(value);
  const pieces = buildPieces(value.literalText.length, quotes, headers, [], urls, noise);
  matchCache.set(value, pieces);
  return pieces;
}

export function isUrlTerm(term: string) {
  return /[/?=&#.]|http/iu.test(term);
}

export function allowedPiece(
  piece: BodyPiece,
  term: string,
  mode: SearchMode,
  filters: BodyFilters,
): boolean {
  if (mode === 'literal') return true;
  return (
    !piece.header &&
    !(filters.excludeQuotes && piece.kind === 'quote') &&
    !(filters.excludeSignatures && piece.signature) &&
    !(piece.noise && !isUrlTerm(term))
  );
}

/** Normalizing a visible slice can differ from searching the normalized whole body. */
export function bodyBoundaryCanChangeText(value: IndexedFieldValue, filters: BodyFilters): boolean {
  const raw = value.literalText;
  const canCutInsideLine =
    value.quoteHeaderRanges?.length ||
    (filters.excludeQuotes && value.quoteBodyRanges?.length) ||
    raw.includes('://');
  return Boolean(canCutInsideLine) && (/[Σ\p{M}]/u.test(raw) || raw.normalize('NFKC') !== raw);
}

/** Keep adjacent eligible intervals joined, including phrases spanning a URL boundary. */
export function eligibleBody(
  value: IndexedFieldValue,
  term: string,
  mode: SearchMode,
  filters: BodyFilters,
) {
  if (mode === 'literal')
    return value.literalText ? [{ start: 0, end: value.literalText.length }] : [];
  // 通常・かな検索では引用を含めても引用ヘッダーを除くため、ヘッダー付きの本文は丸ごと返せない。
  if (
    !filters.excludeQuotes &&
    !filters.excludeSignatures &&
    !bodyHeaderRanges(value).length &&
    (isUrlTerm(term) || !value.literalText.includes('://'))
  ) {
    return value.literalText ? [{ start: 0, end: value.literalText.length }] : [];
  }
  const regions = filters.excludeSignatures ? bodyRegions(value) : matchBodyRegions(value);
  const spans: { start: number; end: number }[] = [];
  for (const piece of regions) {
    if (!allowedPiece(piece, term, mode, filters)) continue;
    const last = spans.at(-1);
    if (last?.end === piece.start) last.end = piece.end;
    else spans.push({ start: piece.start, end: piece.end });
  }
  return spans;
}
