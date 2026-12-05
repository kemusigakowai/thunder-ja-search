import type {
  HeaderReading,
  IndexedFieldValue,
  IndexedTextRecord,
  MimePart,
  StoredDocument,
} from '../domain/models';
import { decodeAttachment, type FileFormat } from '../extraction/attachment-decoder';
import { MimeTextExtractor } from '../extraction/mime-text-extractor';
import { documentPostingGrams } from '../search/document-posting-grams';
import { mergeHeaderRanges, plainQuoteHeaderRanges } from '../search/quote-headers';
import { normalizeForIndex } from '../search/text-normalizer';
import { fingerprint } from '../thunderbird/thunderbird-gateway';

import { calculateHeaderReading, needsReadingDictionary } from '../search/readings';
import { loadReadings } from './reading-dictionary';

type TransferValue = Omit<IndexedFieldValue, 'normalizedText'> & { legacyNormalized?: string };
export type GramInput = Omit<StoredDocument, 'content'> & {
  content: Omit<IndexedTextRecord, 'values'> & { values: readonly TransferValue[] };
};

export type IndexWork =
  | { type: 'readings'; names: readonly string[] }
  | { type: 'mime'; mime: MimePart }
  | { type: 'attachment'; kind: FileFormat; file: Blob; pdfBase: string }
  | { type: 'grams'; items: readonly GramInput[] };

async function processMime(mime: MimePart) {
  const { htmlQuoteHeaders, htmlQuoteBodies, ...extracted } = new MimeTextExtractor().extract(mime);
  const values: IndexedFieldValue[] = [];
  if (!extracted.isEncrypted) {
    const names =
      extracted.hasAttachments && !extracted.attachmentNames.length
        ? ['']
        : extracted.attachmentNames;
    for (const [field, texts] of [
      ['body', extracted.bodyTexts],
      ['attachment', names],
    ] as const) {
      for (const [index, text] of texts.entries())
        values.push({
          field,
          valueId: field + ':' + index,
          literalText: text,
          normalizedText: normalizeForIndex(text),
          ...(field === 'body'
            ? {
                ...(htmlQuoteBodies?.[index] ? { quoteBodyRanges: htmlQuoteBodies[index] } : {}),
                quoteHeaderRanges: mergeHeaderRanges(
                  plainQuoteHeaderRanges(text),
                  htmlQuoteHeaders?.[index] ?? [],
                ),
              }
            : {}),
        });
    }
  }
  return {
    values,
    isEncrypted: extracted.isEncrypted,
    hasAttachments: extracted.hasAttachments,
    emptyBody: extracted.bodyTexts.every((text) => !text),
    bodyFingerprint: extracted.isEncrypted ? null : await fingerprint(JSON.stringify(extracted)),
  };
}

export interface IndexResults {
  readings: readonly HeaderReading[];
  mime: Awaited<ReturnType<typeof processMime>>;
  attachment: { text: string; normalizedText: string };
  grams: ReadonlyMap<number, readonly string[]>;
}

export function performIndexWork<T extends IndexWork>(
  work: T,
  signal?: AbortSignal,
): Promise<IndexResults[T['type']]>;
export async function performIndexWork(
  work: IndexWork,
  signal?: AbortSignal,
): Promise<IndexResults[keyof IndexResults]> {
  signal?.throwIfAborted();
  switch (work.type) {
    case 'readings':
      if (work.names.some(needsReadingDictionary)) await loadReadings();
      return work.names.map(calculateHeaderReading);
    case 'mime':
      return processMime(work.mime);
    case 'attachment': {
      const text = await decodeAttachment(work.kind, work.file, work.pdfBase, signal);
      return { text, normalizedText: normalizeForIndex(text) };
    }
    case 'grams': {
      const byDocument = new Map<number, readonly string[]>();
      for (const item of work.items) {
        signal?.throwIfAborted();
        const values = item.content.values.map(({ legacyNormalized, ...value }) => ({
          ...value,
          normalizedText: legacyNormalized ?? normalizeForIndex(value.literalText),
        }));
        byDocument.set(
          item.document.docNo,
          documentPostingGrams({
            document: item.document,
            content: { ...item.content, values },
          }),
        );
      }
      return byDocument;
    }
  }
}
