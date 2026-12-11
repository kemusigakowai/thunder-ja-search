import type { DocumentRecord, HeaderReading } from '../domain/models';
import { buildNormalizationMap } from './normalization-map';
import { normalizeText } from './text-normalizer';

export const READING_DICTIONARY_VERSION = 2;

export class MissingReadingDictionary extends Error {}
let dictionaryLoaded = false;
export function needsReadingDictionary(text: string): boolean {
  return /\p{Script=Han}/u.test(normalizeText(text));
}
interface ReadingGroup {
  entries: Map<string, string>;
  longest: number;
}
let dictionary = new Map<number, ReadingGroup>();
const cache = new Map<string, string>();
const MAX_CACHE_CHARACTERS = 1024 * 1024;
let cacheCharacters = 0;

/** Install the complete shipped TSV without constructing an intermediate array of entries. */
export function setReadingDictionary(text: string): void {
  if (!text.length) throw new Error('invalid_dictionary');
  const groups = new Map<number, ReadingGroup>();
  let previousInitial = -1;
  let group: ReadingGroup | undefined;
  for (let start = 0; start < text.length;) {
    const tab = text.indexOf('\t', start);
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    const code = text.codePointAt(start);
    if (code === undefined || tab <= start || tab + 1 >= end) throw new Error('invalid_dictionary');
    const surface = text.slice(start, tab);
    if (!group || code !== previousInitial) {
      group = groups.get(code) ?? { entries: new Map(), longest: 0 };
      groups.set(code, group);
      previousInitial = code;
    }
    group.entries.set(surface, text.slice(tab + 1, end));
    if (surface.length > group.longest) group.longest = surface.length;
    start = end + 1;
  }
  dictionary = groups;
  dictionaryLoaded = true;
  cache.clear();
  cacheCharacters = 0;
}

function* segments(surface: string) {
  for (let start = 0; start < surface.length;) {
    const point = surface.codePointAt(start);
    if (point === undefined) break;
    const char = String.fromCodePoint(point);
    let consumed = char.length;
    let value = char;
    const group = dictionary.get(point);
    if (group && /\p{Script=Han}/u.test(char)) {
      for (let end = Math.min(surface.length, start + group.longest); end > start; end--) {
        const word = group.entries.get(surface.slice(start, end));
        if (word !== undefined) {
          consumed = end - start;
          value = word;
          break;
        }
      }
    }
    yield { start, end: start + consumed, kana: normalizeText(value, 'kana') };
    start += consumed;
  }
}

/** 辞書の最長一致とかなの正規化から照合用の読みを得る。 */
export function reading(text: string): string {
  const cached = cache.get(text);
  if (cached !== undefined) return cached;
  let result = '';
  for (const segment of segments(normalizeText(text))) result += segment.kana;
  const characters = text.length + result.length;
  if (characters > MAX_CACHE_CHARACTERS) return result;
  while (cache.size >= 16_384 || cacheCharacters + characters > MAX_CACHE_CHARACTERS) {
    const oldest = cache.entries().next().value;
    if (!oldest) break;
    cache.delete(oldest[0]);
    cacheCharacters -= oldest[0].length + oldest[1].length;
  }
  cache.set(text, result);
  cacheCharacters += characters;
  return result;
}
export function headerNames(
  document: Pick<DocumentRecord, 'subject' | 'fromValues' | 'toValues'>,
): string[] {
  return [
    ...new Set([
      document.subject,
      ...document.fromValues.map((v) => v.displayName ?? v.headerText),
      ...document.toValues.map((v) => v.displayName ?? v.headerText),
    ]),
  ];
}

export function calculateHeaderReading(original: string): HeaderReading {
  const spans: [number, number, number, number][] = [];
  let kana = '';
  for (const part of segments(normalizeText(original))) {
    const from = kana.length;
    kana += part.kana;
    if (part.end - part.start !== 1 || part.kana.length !== 1)
      spans.push([from, kana.length, part.start, part.end]);
  }
  return { original, kana, spans };
}

/** Persist a complete cache only after this worker has installed the packaged dictionary. */
export function calculateDocumentReadings(document: DocumentRecord) {
  if (!dictionaryLoaded) throw new MissingReadingDictionary();
  return {
    headerReadingVersion: READING_DICTIONARY_VERSION,
    headerReadings: headerNames(document).map(calculateHeaderReading),
  };
}

export function headerReading(document: DocumentRecord, text: string): string {
  const stored = document.headerReadings?.find((v) => v.original === text);
  if (stored) return stored.kana;
  if (!dictionaryLoaded && needsReadingDictionary(text)) throw new MissingReadingDictionary();
  return reading(text);
}

function surfaceOffset(row: HeaderReading, offset: number, end: boolean): number {
  let shift = 0;
  for (const [from, until, start, stop] of row.spans) {
    if (offset < from) break;
    if (offset < until) return end ? stop : start;
    shift = stop - until;
  }
  return offset + shift + Number(end);
}

/** A partial reading inside a dictionary word highlights the entire original word. */
export function matchingReadingSurfaces(
  text: string,
  pattern: RegExp,
  document?: DocumentRecord,
): readonly string[] {
  const cached = document?.headerReadings?.find((v) => v.original === text);
  if (!pattern.test(cached?.kana ?? (document ? headerReading(document, text) : reading(text))))
    return [];
  const row = cached ?? calculateHeaderReading(text);
  const surface = normalizeText(text);
  const map = surface === text ? null : buildNormalizationMap(text);
  if (surface !== text && !map) return [];
  const matches = new Set<string>();
  for (const match of row.kana.matchAll(new RegExp(pattern.source, 'g'))) {
    const from = surfaceOffset(row, match.index, false);
    const to = surfaceOffset(row, match.index + match[0].length - 1, true);
    const start = map?.sourceRanges[from]?.startUtf16 ?? from;
    const end = map?.sourceRanges[to - 1]?.endUtf16 ?? to;
    matches.add(text.slice(start, end));
    if (matches.size >= 8) break;
  }
  return [...matches];
}

export function headerReadings(
  document: DocumentRecord,
  subjectOnly = false,
): readonly { original: string; reading: string }[] {
  return (subjectOnly ? [document.subject] : headerNames(document))
    .filter((text) => /\p{Script=Han}/u.test(text))
    .map((original) => ({ original, reading: headerReading(document, original) }));
}
