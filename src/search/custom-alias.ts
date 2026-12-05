import type { DocumentRecord, SearchField, SearchMode, SearchTerm } from '../domain/models';
import { normalizeText } from './text-normalizer';
import { termNeedles, includesNeedle } from './prepared-query';
import { romajiPattern } from './romaji';

export interface CustomAlias {
  readonly kind: 'address' | 'surface';
  readonly target: string;
  readonly reading: string;
}

export function cleanAlias(kind: string, target: string, reading: string): CustomAlias {
  const value = target.trim();
  const name = reading.trim();
  if (
    !value ||
    !name ||
    value.length > 320 ||
    name.length > 128 ||
    (kind !== 'surface' && kind !== 'address') ||
    (kind === 'address' && !/^[^\s<>@]+@[^\s<>@]+$/u.test(value))
  )
    throw new Error('invalid_alias');
  return { kind, target: kind === 'address' ? value.toLowerCase() : value, reading: name };
}

export function matchingAliases(
  term: SearchTerm,
  mode: SearchMode,
  romaji: boolean,
  aliases: readonly CustomAlias[],
): readonly CustomAlias[] {
  if (
    !aliases.length ||
    (term.field && !['reading', 'subject', 'from', 'to', 'person'].includes(term.field))
  )
    return [];
  const matchMode = mode === 'literal' ? mode : 'kana';
  const needles = termNeedles(term, matchMode);
  const pattern = romaji && mode !== 'literal' ? romajiPattern(term.text) : null;
  return aliases.filter((alias) => {
    if (alias.kind === 'address' && term.field === 'subject') return false;
    const name = normalizeText(alias.reading, matchMode);
    return includesNeedle(name, needles) || Boolean(pattern?.test(name));
  });
}

/** Only a complete personal reading suppresses guesses for unrelated addresses.
 * A short query may legitimately match the readings of several names. */
export function selectsAddressAlias(
  term: SearchTerm,
  mode: SearchMode,
  romaji: boolean,
  aliases: readonly CustomAlias[],
): boolean {
  const personal = aliases.filter((alias) => alias.kind === 'address');
  if (!personal.length) return false;
  const matchMode = mode === 'literal' ? mode : 'kana';
  const input = normalizeText(term.text, matchMode);
  const pattern = romaji && mode !== 'literal' ? romajiPattern(term.text) : null;
  const complete = pattern ? new RegExp('^(?:' + pattern.source + ')$') : null;
  return personal.some((alias) => {
    const name = normalizeText(alias.reading, matchMode);
    return name === input || Boolean(complete?.test(name));
  });
}

export function aliasFields(
  document: DocumentRecord,
  term: SearchTerm,
  targets: readonly SearchField[] | undefined,
  alias: CustomAlias,
): SearchField[] {
  const fields: SearchField[] = [];
  const allowed = (field: SearchField) =>
    term.field === 'reading' ||
    term.field === field ||
    (term.field === 'person' && field !== 'subject') ||
    (term.field === null && (!targets || targets.includes(field)));
  const surface = normalizeText(alias.target);
  if (
    alias.kind === 'surface' &&
    allowed('subject') &&
    normalizeText(document.subject).includes(surface)
  )
    fields.push('subject');
  for (const [field, boxes] of [
    ['from', document.fromValues],
    ['to', document.toValues],
  ] as const) {
    if (
      allowed(field) &&
      boxes.some((box) =>
        alias.kind === 'address'
          ? box.address?.trim().toLowerCase() === alias.target
          : normalizeText(box.displayName ?? box.headerText).includes(surface),
      )
    )
      fields.push(field);
  }
  return fields;
}
