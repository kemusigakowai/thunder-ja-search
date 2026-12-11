import {
  matchingAliases,
  selectsAddressAlias,
  aliasFields,
  type CustomAlias,
} from './custom-alias';
import { matchesRomajiHeader, prepareRomajiTerm } from './romaji';
import { headerReadings } from './readings';
import { ADDITIONAL_GROUPS } from './kanji-variants';
import {
  bodyBoundaryCanChangeText,
  eligibleBody,
  isUrlTerm,
  type BodyFilters,
} from './body-regions';
import { includesNeedle, prepareQuery, termNeedles } from './prepared-query.js';
import {
  NORMALIZATION_VERSION,
  normalizeForIndex,
  foldKana,
  foldStoredVariants,
  stableBodyNeedle,
  normalizeText,
} from './text-normalizer.js';
import type {
  ContactRecord,
  DocumentRecord,
  IndexedFieldValue,
  MailboxValue,
  ParsedQuery,
  SearchFilters,
  SearchField,
  SearchMode,
  SearchTerm,
  StoredDocument,
} from '../domain/models.js';

function headerValue(
  field: IndexedFieldValue['field'],
  valueId: string,
  text: string,
): IndexedFieldValue {
  return { field, valueId, literalText: text, normalizedText: normalizeForIndex(text) };
}

function mailboxTexts(mailboxes: readonly MailboxValue[]): readonly string[] {
  return mailboxes.flatMap((mailbox) => [
    mailbox.headerText,
    mailbox.displayName ?? '',
    mailbox.address ?? '',
  ]);
}

/** pending本文でも取得済みヘッダーを検索する。異なる値は連結しない。 */
export function getSearchValues(stored: StoredDocument): readonly IndexedFieldValue[] {
  const document = stored.document;
  const values = [...stored.content.values];
  const append = (field: 'subject' | 'from' | 'to', texts: readonly string[]) => {
    const present = new Set(
      stored.content.normalizationVersion === NORMALIZATION_VERSION
        ? stored.content.values.filter((v) => v.field === field).map((v) => v.literalText)
        : [],
    );
    for (const [i, text] of texts.entries()) {
      if (present.has(text)) continue;
      values.push(headerValue(field, 'header:' + field + ':' + i, text));
      present.add(text);
    }
  };
  append('subject', [document.subject]);
  if (document.fromValues.length) append('from', mailboxTexts(document.fromValues));
  if (document.toValues.length) append('to', mailboxTexts(document.toValues));
  return values;
}

/** One row is held between final matching and relevance scoring. */
export class RankedDocumentValues {
  private current: StoredDocument | undefined;
  private values: readonly IndexedFieldValue[] = [];
  private readonly normalized = new Map<IndexedFieldValue, string>();
  constructor(private readonly mode: SearchMode) {}

  forRow(stored: StoredDocument): readonly IndexedFieldValue[] {
    if (stored !== this.current) {
      this.current = stored;
      this.values = getSearchValues(stored);
      this.normalized.clear();
    }
    return this.values;
  }

  text(value: IndexedFieldValue): string {
    if (this.mode === 'literal') return value.literalText;
    const cached = this.normalized.get(value);
    if (cached !== undefined) return cached;
    const normalized =
      this.current?.content.normalizationVersion === NORMALIZATION_VERSION
        ? foldStoredVariants(value.normalizedText)
        : normalizeText(value.literalText);
    const result = this.mode === 'kana' ? foldKana(normalized) : normalized;
    this.normalized.set(value, result);
    return result;
  }
}

/** 名前の照合は登録アドレスで結び付いた差出人・宛先にだけ適用する。 */
export function matchesContactTerm(
  stored: StoredDocument,
  term: SearchTerm,
  mode: SearchMode,
  contacts: readonly ContactRecord[],
): boolean {
  if (
    term.field !== null &&
    term.field !== 'person' &&
    term.field !== 'from' &&
    term.field !== 'to'
  )
    return false;
  const mailboxes =
    term.field === 'from'
      ? stored.document.fromValues
      : term.field === 'to'
        ? stored.document.toValues
        : [...stored.document.fromValues, ...stored.document.toValues];
  const addresses = new Set(
    mailboxes.flatMap((mailbox) =>
      mailbox.address === null ? [] : [mailbox.address.trim().toLowerCase()],
    ),
  );
  const needles = termNeedles(term, mode);
  return contacts.some(
    (contact) =>
      contact.addresses.some((address) => addresses.has(address.trim().toLowerCase())) &&
      contact.names.some((name) => includesNeedle(normalizeText(name, mode), needles)),
  );
}

/** Apply only predicates that can be decided from the document header. */
export function matchHeaderFilters(
  document: DocumentRecord,
  query: ParsedQuery,
  filters: SearchFilters,
  selectedFolders?: ReadonlySet<string>,
): boolean {
  if (query.emptySubject && document.subject.trim() !== '') return false;
  if (selectedFolders !== undefined && !selectedFolders.has(document.folderKey)) return false;
  if (filters.folderKeys.length > 0 && !filters.folderKeys.includes(document.folderKey))
    return false;
  if (filters.isRead !== null && document.isRead !== filters.isRead) return false;
  if (filters.isFlagged !== null && document.isFlagged !== filters.isFlagged) return false;
  if (filters.hasAttachments !== null && document.hasAttachments !== filters.hasAttachments)
    return false;
  const lower = [query.fromInclusiveMs, filters.fromInclusiveMs];
  const upper = [query.toExclusiveMs, filters.toExclusiveMs];
  if (lower.some((v) => v !== null && (document.sentAtMs === null || document.sentAtMs < v)))
    return false;
  if (upper.some((v) => v !== null && (document.sentAtMs === null || document.sentAtMs >= v)))
    return false;
  const readings = query.terms.filter((term) => term.field === 'reading');
  if (readings.length) {
    const values = headerReadings(document);
    return readings.every((term) =>
      values.some((value) => value.reading.includes(normalizeText(term.text, 'kana'))),
    );
  }
  return true;
}

/** Explicit prefixes keep their own field regardless of the general search scope. */
export function termSearchesField(
  term: Pick<SearchTerm, 'field'>,
  field: SearchField,
  targets?: readonly SearchField[],
): boolean {
  if (term.field === null) return targets === undefined || targets.includes(field);
  if (term.field === 'person') return field === 'from' || field === 'to';
  return term.field === field;
}

/** 検索語と連絡先の変換を共有し、値の境界を保った最終照合を作る。 */
export function prepareDocumentMatcher(
  query: ParsedQuery,
  filters: SearchFilters,
  mode: SearchMode,
  contacts: readonly ContactRecord[] = [],
  romaji = false,
): (stored: StoredDocument) => boolean {
  const matches = prepareContentMatcher(
    query,
    mode,
    contacts,
    filters.targetFields,
    romaji,
    [],
    undefined,
    filters,
  );
  return (stored) => matchHeaderFilters(stored.document, query, filters) && matches(stored);
}

/** ヘッダー条件を通過したメールの語句を最終照合する。 */
export function prepareContentMatcher(
  query: ParsedQuery,
  mode: SearchMode,
  contacts: readonly ContactRecord[],
  targets?: readonly SearchField[],
  romaji = false,
  aliases: readonly CustomAlias[] = [],
  rankedValues?: RankedDocumentValues,
  filters: BodyFilters = {},
): (stored: StoredDocument) => boolean {
  const terms = prepareQuery(query, mode).map((term) => ({
    ...term,
    stableNeedles: term.needles.every(stableBodyNeedle),
    aliases: matchingAliases(term, mode, romaji, aliases),
    exactAddressAlias: selectsAddressAlias(term, mode, romaji, aliases),
    reading: romaji ? prepareRomajiTerm(term, mode, targets) : null,
  }));
  const registered = aliases.length
    ? new Set(aliases.filter((a) => a.kind === 'address').map((a) => a.target))
    : undefined;
  const contactNames = new Map<string, string[]>();
  for (const contact of contacts) {
    const names = contact.names.map((name) => normalizeText(name, mode));
    for (const address of contact.addresses) {
      const key = address.trim().toLowerCase();
      contactNames.set(key, [...(contactNames.get(key) ?? []), ...names]);
    }
  }
  const priority = (term: SearchTerm) => {
    if (
      term.field === 'subject' ||
      term.field === 'from' ||
      term.field === 'to' ||
      term.field === 'person' ||
      term.field === 'attachment'
    )
      return 0;
    return term.excluded ? 1 : 2;
  };
  terms.sort((a, b) => priority(a) - priority(b));
  const foldVariants =
    mode !== 'literal' &&
    terms.some((term) =>
      term.needles.some(
        (n) => n.includes('~') || ADDITIONAL_GROUPS.some((group) => n.includes(group.charAt(0))),
      ),
    );
  const foldScripts =
    mode === 'kana' && terms.some((term) => term.needles.some((n) => /[ぁ-ゖゝゞ]/u.test(n)));
  return (stored) => {
    if (terms.every((term) => term.field === 'reading' && !term.aliases.length)) return true;
    const values = rankedValues?.forRow(stored) ?? getSearchValues(stored);
    // Header matches should short-circuit before opening quoted or attached text.
    const headerFirst = values.filter((v) => v.field !== 'body' && v.field !== 'file');
    const content = values.filter((v) => v.field === 'body' || v.field === 'file');
    const caches = [
      new Map<IndexedFieldValue, readonly string[] | null>(),
      new Map<IndexedFieldValue, readonly string[] | null>(),
    ] as const;
    const fold = (normalized: string): string => {
      const text = foldScripts ? foldKana(normalized) : normalized;
      return foldVariants ? foldStoredVariants(text) : text;
    };
    const fullTexts = new Map<IndexedFieldValue, string>();
    const fullText = (v: IndexedFieldValue) => {
      if (rankedValues) return rankedValues.text(v);
      let text = fullTexts.get(v);
      if (text === undefined) {
        text = fold(
          stored.content.normalizationVersion === NORMALIZATION_VERSION
            ? v.normalizedText
            : normalizeForIndex(v.literalText),
        );
        fullTexts.set(v, text);
      }
      return text;
    };
    const unstable = new Map<IndexedFieldValue, boolean>();
    const boundaryCanChangeText = (v: IndexedFieldValue) => {
      let result = unstable.get(v);
      if (result === undefined) {
        result = bodyBoundaryCanChangeText(v, filters);
        unstable.set(v, result);
      }
      return result;
    };
    const matchesValue = (v: IndexedFieldValue, term: (typeof terms)[number]): boolean => {
      if (!termSearchesField(term, v.field, targets)) return false;
      if (mode === 'literal') return includesNeedle(v.literalText, term.needles);
      const fullMatch = includesNeedle(fullText(v), term.needles);
      if (v.field !== 'body') return fullMatch;
      if (!fullMatch && (term.stableNeedles || !boundaryCanChangeText(v))) return false;
      const cache = caches[isUrlTerm(term.text) ? 1 : 0];
      let parts = cache.get(v);
      if (parts === null) return fullMatch;
      if (!parts) {
        const ranges = eligibleBody(v, term.text, mode, filters);
        if (
          ranges.length === 1 &&
          ranges[0]?.start === 0 &&
          ranges[0].end === v.literalText.length
        ) {
          cache.set(v, null);
          return fullMatch;
        }
        parts = ranges.map(({ start, end }) =>
          fold(normalizeForIndex(v.literalText.slice(start, end))),
        );
        cache.set(v, parts);
      }
      return parts.some((text) => includesNeedle(text, term.needles));
    };
    const matchesTerm = (term: (typeof terms)[number]): boolean => {
      if (term.aliases.some((alias) => aliasFields(stored.document, term, targets, alias).length))
        return true;
      if (term.field === 'reading')
        return (
          !term.aliases.length ||
          headerReadings(stored.document, term.exactAddressAlias).some((value) =>
            value.reading.includes(normalizeText(term.text, 'kana')),
          )
        );
      if (
        term.reading &&
        matchesRomajiHeader(stored.document, term.reading, registered, term.exactAddressAlias)
      )
        return true;
      if (term.field === 'person' && term.needle.includes('@')) {
        return [...stored.document.fromValues, ...stored.document.toValues].some(
          (box) => box.address !== null && normalizeText(box.address, mode) === term.needle,
        );
      }
      const includes = (v: IndexedFieldValue) => matchesValue(v, term);
      if (headerFirst.some(includes) || content.some(includes)) return true;
      if (
        contactNames.size === 0 ||
        (term.field !== null &&
          term.field !== 'person' &&
          term.field !== 'from' &&
          term.field !== 'to')
      )
        return false;
      const mailboxes = [
        ...(termSearchesField(term, 'from', targets) ? stored.document.fromValues : []),
        ...(termSearchesField(term, 'to', targets) ? stored.document.toValues : []),
      ];
      return mailboxes.some(
        (mailbox) =>
          mailbox.address !== null &&
          (contactNames.get(mailbox.address.trim().toLowerCase()) ?? []).some((name) =>
            includesNeedle(name, term.needles),
          ),
      );
    };
    return terms.every((term) => (term.excluded ? !matchesTerm(term) : matchesTerm(term)));
  };
}

/** 最終部分一致とフィルターをANDで照合する。未知の添付状態は両条件から除く。 */
export function matchDocument(
  stored: StoredDocument,
  query: ParsedQuery,
  filters: SearchFilters,
  mode: SearchMode,
  contacts: readonly ContactRecord[] = [],
  romaji = false,
): boolean {
  return prepareDocumentMatcher(query, filters, mode, contacts, romaji)(stored);
}
