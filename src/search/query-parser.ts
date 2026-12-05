import type { StructuredQuery } from '../domain/models';
import { parseDateBoundary, periodBounds } from './date-boundary.js';
import { MAX_QUERY_LENGTH_UTF16, MAX_QUERY_TERM_COUNT } from '../domain/limits.js';
import type { ParsedQuery, QueryError, Result, SearchField, SearchTerm } from '../domain/models.js';

type Prefix =
  | SearchField
  | 'after'
  | 'before'
  | 'until'
  | 'on'
  | 'period'
  | 'exclude'
  | 'person'
  | 'subject-state'
  | 'exclude-from';

const prefixes = new Map<string, Prefix>([
  ['件名状態', 'subject-state'],
  ['subject-state', 'subject-state'],
  ['person', 'person'],
  ['相手', 'person'],
  ['exclude', 'exclude'],
  ['除外', 'exclude'],
  ['差出人除外', 'exclude-from'],
  ['exclude-from', 'exclude-from'],
  ['period', 'period'],
  ['期間', 'period'],
  ['subject', 'subject'],
  ['件名', 'subject'],
  ['from', 'from'],
  ['差出人', 'from'],
  ['送信者', 'from'],
  ['to', 'to'],
  ['宛先', 'to'],
  ['body', 'body'],
  ['本文', 'body'],
  ['file', 'file'],
  ['添付本文', 'file'],
  ['読み', 'reading'],
  ['reading', 'reading'],
  ['attachment', 'attachment'],
  ['添付名', 'attachment'],
  ['添付ファイル名', 'attachment'],
  ['after', 'after'],
  ['開始日', 'after'],
  ['until', 'until'],
  ['終了日', 'until'],
  ['まで', 'until'],
  ['before', 'before'],
  ['終了日より前', 'before'],
  ['on', 'on'],
  ['日付', 'on'],
]);

export function isQueryPrefix(name: string, field: string): boolean {
  return prefixes.get(name) === field;
}

export type QueryIssue =
  'escape' | 'quote' | 'value' | 'subject' | 'period' | 'date' | 'length' | 'terms';
type LocatedError = QueryError & { readonly reason: QueryIssue };

function fail(
  code: QueryError['code'],
  startUtf16: number,
  endUtf16: number,
  reason: QueryIssue,
): Result<never, LocatedError> {
  return { ok: false, error: { code, startUtf16, endUtf16, reason } };
}

function queryBuilder(now = new Date()) {
  const terms: SearchTerm[] = [];
  let fromInclusiveMs: number | null = null;
  let toExclusiveMs: number | null = null;
  let emptySubject = false;
  return {
    add(prefix: Prefix | undefined, token: string, start: number, index: number) {
      if (prefix === 'subject-state') {
        if (token !== '無題') return fail('invalid_query', start, index, 'subject');
        emptySubject = true;
      } else if (prefix === 'period') {
        const bounds = periodBounds(token, now);
        if (!bounds) return fail('invalid_date', start, index, 'period');
        fromInclusiveMs = Math.max(fromInclusiveMs ?? -Infinity, bounds[0]);
        toExclusiveMs = Math.min(toExclusiveMs ?? Infinity, bounds[1]);
      } else if (prefix === 'exclude' || prefix === 'exclude-from') {
        terms.push({
          text: token,
          field: prefix === 'exclude-from' ? 'from' : null,
          excluded: true,
        });
      } else if (
        prefix === 'after' ||
        prefix === 'before' ||
        prefix === 'until' ||
        prefix === 'on'
      ) {
        const boundary = parseDateBoundary(token);
        if (boundary === null) return fail('invalid_date', start, index, 'date');
        if (prefix === 'after' || prefix === 'on') {
          fromInclusiveMs =
            fromInclusiveMs === null ? boundary : Math.max(fromInclusiveMs, boundary);
        }
        if (prefix !== 'after') {
          const end = new Date(boundary);
          if (prefix === 'on' || prefix === 'until') {
            end.setDate(end.getDate() + 1);
            end.setHours(0, 0, 0, 0);
          }
          toExclusiveMs =
            toExclusiveMs === null ? end.getTime() : Math.min(toExclusiveMs, end.getTime());
        }
      } else {
        terms.push({ field: prefix ?? null, text: token });
      }
      return null;
    },
    result(): Result<ParsedQuery, LocatedError> {
      return {
        ok: true,
        value: {
          terms,
          fromInclusiveMs,
          toExclusiveMs,
          ...(emptySubject ? { emptySubject: true } : {}),
        },
      };
    },
  };
}

export function parseStructuredQuery(input: StructuredQuery): Result<ParsedQuery, LocatedError> {
  const builder = queryBuilder();
  if (input.tokens.length + input.freeTerms.length > MAX_QUERY_TERM_COUNT)
    return fail('query_too_long', 0, 0, 'terms');
  let size = 0;
  for (const { field, value } of input.tokens) {
    const prefix = prefixes.get(field);
    if (!prefix || prefix !== field || !value) return fail('invalid_query', 0, 0, 'value');
    size += value.length + 1;
    if (size - 1 > MAX_QUERY_LENGTH_UTF16) return fail('query_too_long', 0, size - 1, 'length');
    const error = builder.add(prefix, value, 0, 0);
    if (error) return error;
  }
  for (const value of input.freeTerms) {
    if (!value) return fail('invalid_query', 0, 0, 'value');
    size += value.length + 1;
    if (size - 1 > MAX_QUERY_LENGTH_UTF16) return fail('query_too_long', 0, size - 1, 'length');
    builder.add(undefined, value, 0, 0);
  }
  return builder.result();
}

type TokenListener = (start: number, end: number, prefix: string, token: string) => void;

export function parseSearchQuery(text: string, onToken?: TokenListener) {
  return parseInput(text, onToken, false);
}

/** 読み込み時に一度だけ使う旧保存形式の字句変換。 */
export function parseLegacySavedQuery(text: string, onToken: TokenListener) {
  return parseInput(text, onToken, true);
}
/** 引用符・限定フィールド・日付を解析する。エラー位置は元入力のUTF-16位置。 */
function parseInput(
  text: string,
  onToken: TokenListener | undefined,
  legacy: boolean,
): Result<ParsedQuery, LocatedError> {
  const builder = queryBuilder();
  if (text.length > MAX_QUERY_LENGTH_UTF16) {
    return fail('query_too_long', MAX_QUERY_LENGTH_UTF16, text.length, 'length');
  }
  let index = 0;
  let tokenCount = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text.charAt(index))) index += 1;
    if (index === text.length) break;
    const start = index;
    let prefix: Prefix | undefined;
    // 接頭辞は引用符の外の先頭だけを認識する。URLなどはそのまま残す。
    const prefixMatch = /^([^\s:"：\\]+)[:：]/u.exec(text.slice(index));
    if (prefixMatch?.[1]) {
      prefix = prefixes.get(prefixMatch[1]);
      if (legacy && prefix === 'until') prefix = undefined;
      if (prefix !== undefined) index += prefixMatch[0].length;
    }
    let token = '';
    let isQuoted = false;
    let quoteStart = index;
    while (index < text.length) {
      const character = text.charAt(index);
      if (!isQuoted && /\s/u.test(character)) break;
      if (character === '"') {
        isQuoted = !isQuoted;
        if (isQuoted) quoteStart = index;
        index += 1;
      } else if ((isQuoted || legacy) && character === '\\') {
        const escaped = text.charAt(index + 1);
        if (escaped !== '"' && escaped !== '\\') {
          return fail('invalid_query', index, Math.min(index + 2, text.length), 'escape');
        }
        token += escaped;
        index += 2;
      } else {
        token += character;
        index += 1;
      }
    }
    if (isQuoted) return fail('invalid_query', quoteStart, text.length, 'quote');
    if (token.length === 0) return fail('invalid_query', start, index, 'value');
    tokenCount += 1;
    if (tokenCount > MAX_QUERY_TERM_COUNT) return fail('query_too_long', start, index, 'terms');
    onToken?.(start, index, prefix ?? '', token);
    const error = builder.add(prefix, token, start, index);
    if (error) return error;
  }
  return builder.result();
}
