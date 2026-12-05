import { parseSearchQuery, parseLegacySavedQuery, parseStructuredQuery } from './query-parser';

import { MAX_QUERY_TERM_COUNT, MAX_QUERY_LENGTH_UTF16 } from '../domain/limits';
import type { ConditionToken, StructuredQuery } from '../domain/models';
export type { ConditionToken, StructuredQuery } from '../domain/models';

export function splitQuery(text: string, grammar: 1 | 2 = 2): StructuredQuery | null {
  const freeTerms: string[] = [],
    tokens: ConditionToken[] = [];
  const parse = grammar === 1 ? parseLegacySavedQuery : parseSearchQuery;
  const result = parse(text, (_a, _b, field, value) => {
    if (field) tokens.push({ field, value });
    else freeTerms.push(value);
  });
  return result.ok ? { freeTerms, tokens } : null;
}

export function quoteTerm(value: string, free = false): string {
  return /[\s"]/u.test(value) ||
    (!free && value.includes('\\')) ||
    (free &&
      /[:：]/u.test(value) &&
      Boolean(splitQuery(value)?.tokens.length || !parseSearchQuery(value).ok))
    ? '"' + value.replace(/["\\]/gu, '\\$&') + '"'
    : value;
}

export function tokenText(token: ConditionToken): string {
  return token.field + ':' + quoteTerm(token.value);
}
export function readStructuredQuery(input: unknown): StructuredQuery | null {
  if (
    !input ||
    typeof input !== 'object' ||
    !('tokens' in input) ||
    !('freeTerms' in input) ||
    !Array.isArray(input.tokens) ||
    !Array.isArray(input.freeTerms) ||
    input.tokens.length + input.freeTerms.length > MAX_QUERY_TERM_COUNT ||
    !input.freeTerms.every(
      (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_QUERY_LENGTH_UTF16,
    )
  )
    return null;
  const tokens: ConditionToken[] = [];
  for (const token of input.tokens) {
    if (
      !token ||
      typeof token !== 'object' ||
      typeof token.field !== 'string' ||
      token.field.length > MAX_QUERY_LENGTH_UTF16 ||
      typeof token.value !== 'string' ||
      token.value.length > MAX_QUERY_LENGTH_UTF16
    )
      return null;
    tokens.push({ field: token.field, value: token.value });
  }
  const result = { freeTerms: [...input.freeTerms] as string[], tokens };
  return parseStructuredQuery(result).ok ? result : null;
}
