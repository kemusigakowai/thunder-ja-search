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
const cache = new WeakMap<IndexedFieldValue, BodyPiece[]>();
const matchCache = new WeakMap<IndexedFieldValue, BodyPiece[]>();

// Horizontal rules in Japanese mail clients may contain full-width, box-drawing,
// or typographic dashes. Match a whole line, keeping offsets in the original text.
const ruleLine =
  /^[\t \u3000]*((?:>[\t \u3000]*)*)(?:(-{3,5})[\t \u3000]*|(?:[\p{Dash_Punctuation}−=＝ー─━_*＊~〜～][\t \u3000]*){6,})\r?$/gmu;

function hasContactDetails(line: string): boolean {
  const text = line.normalize('NFKC').trim();
  return (
    /^(?:tel(?:ephone)?|fax|phone|電話(?:番号)?|携帯(?:電話)?)\s*[.:：]?\s*[+(\d]/iu.test(text) ||
    /^(?:(?:e[-‐‑–]?mail|mail|メール(?:アドレス)?)\s*[:：]?\s*)?<?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/iu.test(
      text,
    ) ||
    /^〒\s*\d/u.test(text)
  );
}

function enclosedContactCard(block: string, depth: number): boolean {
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
    contact ||= hasContactDetails(content);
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
      enclosedContactCard(text.slice(previous.end, rule.index), depth)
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
    if (
      after &&
      after
        .split(/\r?\n/u, 8)
        .some(
          (line) =>
            hasContactDetails(line) || /^(?:株式会社|有限会社|https?:\/\/\S+$)/iu.test(line.trim()),
        ) &&
      !/[。！？]/u.test(after)
    )
      return blockStart + start + lastRule.index;
  }
  return undefined;
}

function urlRanges(text: string): { urls: number[]; noise: number[] } {
  const urls: number[] = [];
  const noise: number[] = [];
  if (!text.includes('://')) return { urls, noise };
  for (const match of text.matchAll(/https?:\/\/[^\s<>()（）「」『』【】。、！？"'\x60]+/giu)) {
    const url = match[0],
      at = match.index;
    urls.push(at, at + url.length);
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
  const sets = [quotes, headers, signature, urls, noise];
  const bounds = [...new Set([0, textLength, ...sets.flat()])].sort((a, b) => a - b);
  const indices = sets.map(() => 0);
  const pieces: BodyPiece[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const start = bounds[i - 1],
      end = bounds[i];
    if (start === undefined || end === undefined) continue;
    const [quote, header, sig, url, noisy] = sets.map((ranges, j) => {
      let k = indices[j] ?? 0;
      while (k < ranges.length && (ranges[k + 1] ?? Infinity) <= start) k += 2;
      indices[j] = k;
      return (ranges[k] ?? Infinity) <= start;
    });
    pieces.push({
      start,
      end,
      kind: quote || header ? 'quote' : sig ? 'signature' : url ? 'url' : 'normal',
      noise: !!noisy,
      header: !!header,
      signature: !!sig,
    });
  }
  return pieces;
}

export function bodyRegions(value: IndexedFieldValue): BodyPiece[] {
  const cached = cache.get(value);
  if (cached) return cached;
  const text = value.literalText;
  const lines = text.includes('>')
    ? Array.from(text.matchAll(/^[ \t]*>[^\r\n]*/gmu), (m) => [
        m.index,
        m.index + m[0].length,
      ]).flat()
    : [];
  const headers = bodyHeaderRanges(value);
  const quotes = mergeHeaderRanges(value.quoteBodyRanges ?? [], mergeHeaderRanges(headers, lines));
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
  const { urls, noise } = urlRanges(text);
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
  const text = value.literalText;
  const lines = text.includes('>')
    ? Array.from(text.matchAll(/^[ \t]*>[^\r\n]*/gmu), (m) => [
        m.index,
        m.index + m[0].length,
      ]).flat()
    : [];
  const headers = bodyHeaderRanges(value);
  const quotes = mergeHeaderRanges(value.quoteBodyRanges ?? [], mergeHeaderRanges(headers, lines));
  const { urls, noise } = urlRanges(text);
  const pieces = buildPieces(text.length, quotes, headers, [], urls, noise);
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
