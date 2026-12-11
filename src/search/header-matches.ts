import type {
  ContactRecord,
  DocumentRecord,
  MailboxValue,
  ParsedQuery,
  SearchField,
  SearchMode,
} from '../domain/models';
import {
  aliasFields,
  matchingAliases,
  selectsAddressAlias,
  type CustomAlias,
} from './custom-alias';
import { termSearchesField } from './document-matcher';
import { findHighlightRanges } from './highlight-ranges';
import { includesNeedle, prepareQuery } from './prepared-query';
import { headerReading, matchingReadingSurfaces } from './readings';
import { prepareRomajiTerm, type RomajiTerm } from './romaji';
import { normalizeText } from './text-normalizer';

/** Resolve name lookups once per query; address-derived matches belong to a single mailbox. */
export function prepareHeaderMatches(
  query: ParsedQuery,
  mode: SearchMode,
  contacts: readonly ContactRecord[] = [],
  targets?: readonly SearchField[],
  romaji = false,
  aliases: readonly CustomAlias[] = [],
) {
  const terms = prepareQuery(query, mode)
    .filter((t) => !t.excluded)
    .map((term) => ({
      term,
      variants: matchingAliases(term, mode, romaji, aliases),
      personal: selectsAddressAlias(term, mode, romaji, aliases),
      roman: romaji ? prepareRomajiTerm(term, mode, targets) : null,
    }));
  const registered = new Set(aliases.filter((a) => a.kind === 'address').map((a) => a.target));
  const contactHits = new Map<string, Map<string, string>>();
  for (const { term } of terms) {
    if (
      contactHits.has(term.text) ||
      !(termSearchesField(term, 'from', targets) || termSearchesField(term, 'to', targets)) ||
      (term.field === 'person' && term.needle.includes('@'))
    )
      continue;
    const byAddress = new Map<string, string>();
    for (const contact of contacts) {
      const name = contact.names.find((n) => includesNeedle(normalizeText(n, mode), term.needles));
      if (name)
        for (const address of contact.addresses) byAddress.set(address.trim().toLowerCase(), name);
    }
    contactHits.set(term.text, byAddress);
  }
  function mailboxReadingSurfaces(
    document: DocumentRecord,
    field: 'from' | 'to',
    box: MailboxValue,
    roman: RomajiTerm | null,
    personal: boolean,
  ) {
    if (
      !roman?.fields.includes(field) ||
      personal ||
      (box.address && registered.has(box.address.trim().toLowerCase()))
    )
      return [];
    return matchingReadingSurfaces(box.displayName ?? box.headerText, roman.pattern, document);
  }
  function mailboxNeedles(document: DocumentRecord, field: 'from' | 'to', box: MailboxValue) {
    const needles = new Set<string>();
    const name = box.displayName ?? box.headerText;
    const address = box.address?.trim().toLowerCase();
    for (const { term, variants, personal, roman } of terms) {
      if (term.field !== 'reading' && !termSearchesField(term, field, targets)) continue;
      for (const alias of variants) {
        if (
          alias.kind === 'address'
            ? address === alias.target
            : normalizeText(name).includes(normalizeText(alias.target))
        )
          needles.add(normalizeText(alias.target, mode));
      }
      if (term.field === 'reading') {
        if (
          !personal &&
          /\p{Script=Han}/u.test(name) &&
          headerReading(document, name).includes(normalizeText(term.text, 'kana'))
        )
          needles.add(normalizeText(name, mode));
        continue;
      }
      if (term.field === 'person' && term.needle.includes('@')) {
        if (box.address && normalizeText(box.address, mode) === term.needle)
          needles.add(term.needle);
        continue;
      }
      for (const n of term.needles) needles.add(n);
      if (address && contactHits.get(term.text)?.has(address))
        needles.add(normalizeText(box.address ?? '', mode));
      for (const surface of mailboxReadingSurfaces(document, field, box, roman, personal))
        needles.add(normalizeText(surface, mode));
    }
    return [...needles];
  }
  function subjectHighlights(document: DocumentRecord) {
    const needles = new Set<string>();
    for (const { term, variants, roman } of terms) {
      for (const alias of variants)
        if (aliasFields(document, term, targets, alias).includes('subject'))
          needles.add(normalizeText(alias.target, mode));
      if (term.field === 'reading') {
        if (
          /\p{Script=Han}/u.test(document.subject) &&
          headerReading(document, document.subject).includes(normalizeText(term.text, 'kana'))
        )
          needles.add(normalizeText(document.subject, mode));
      } else if (termSearchesField(term, 'subject', targets)) {
        for (const n of term.needles) needles.add(n);
        if (roman?.fields.includes('subject'))
          for (const surface of matchingReadingSurfaces(document.subject, roman.pattern, document))
            needles.add(normalizeText(surface, mode));
      }
    }
    return findHighlightRanges(document.subject, [...needles], mode).slice(0, 128);
  }
  function mailboxHeader(
    document: DocumentRecord,
    field: 'from' | 'to',
    boxes: readonly MailboxValue[],
    separator: string,
  ) {
    const ranges = [];
    let text = '';
    for (const box of boxes) {
      if (text) text += separator;
      const offset = text.length;
      const needles = mailboxNeedles(document, field, box);
      let label = box.headerText;
      if (
        box.address &&
        !label.includes(box.address) &&
        !findHighlightRanges(label, needles, mode).length &&
        findHighlightRanges(box.address, needles, mode).length
      )
        label += ' <' + box.address + '>';
      text += label;
      if (ranges.length < 128)
        for (const r of findHighlightRanges(label, needles, mode).slice(0, 128 - ranges.length))
          ranges.push({ startUtf16: offset + r.startUtf16, endUtf16: offset + r.endUtf16 });
    }
    return { text, ranges };
  }
  return { mailboxReadingSurfaces, mailboxNeedles, mailboxHeader, subjectHighlights, contactHits };
}
