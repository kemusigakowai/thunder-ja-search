import { readThreadHeaders } from '../search/threads';
import type {
  DocumentRecord,
  IndexedFieldValue,
  IndexedTextRecord,
  ThreadHeaders,
} from '../domain/models';
import { runIndexWork } from './index-worker-client';
import type { IndexResults } from '../workers/index-work';
import { NORMALIZATION_VERSION, normalizeForIndex } from '../search/text-normalizer';
import { fingerprint } from '../thunderbird/thunderbird-gateway';
import { performanceRecorder } from '../diagnostics/performance-recorder';

import { extractAttachmentTexts } from '../extraction/attachment-text';
export const EXTRACTION_VERSION = 2;
// 0.9.0 stored these same fingerprints for a genuine empty body and for an interrupted IMAP read.
export async function legacyEmptyFingerprints(): Promise<ReadonlySet<string>> {
  const inputs = [[], ['']].map((bodyTexts) =>
    JSON.stringify({
      bodyTexts,
      attachmentNames: [],
      hasAttachments: false,
      isEncrypted: false,
    }),
  );
  return new Set(await Promise.all(inputs.map(fingerprint)));
}

export type BodyIndexStage =
  'message.get-full' | 'body.extract' | 'body.normalize' | 'storage.commit';
export interface BodyIndexDiagnostics {
  record?(stage: BodyIndexStage, elapsedMs: number): void;
}

export function headerValues(document: DocumentRecord): readonly IndexedFieldValue[] {
  const make = (
    field: IndexedFieldValue['field'],
    text: string,
    index: number,
  ): IndexedFieldValue => ({
    field,
    valueId: `${field}:${index}`,
    literalText: text,
    normalizedText: normalizeForIndex(text),
  });
  return [
    make('subject', document.subject, 0),
    ...document.fromValues.map((value, index) => make('from', value.headerText, index)),
    ...document.toValues.map((value, index) => make('to', value.headerText, index)),
  ];
}

export class BodyIndexer {
  constructor(private readonly diagnostics: BodyIndexDiagnostics = performanceRecorder) {}

  async fetch(
    apiMessageId: number,
    document: DocumentRecord,
    generation: number,
    signal?: AbortSignal,
    includeFiles = true,
  ): Promise<IndexedTextRecord & { threadHeaders?: ThreadHeaders }> {
    const base = {
      generation,
      docNo: document.docNo,
      normalizationVersion: NORMALIZATION_VERSION,
      extractionVersion: includeFiles ? EXTRACTION_VERSION : 1,
    };
    const throwIfAborted = (): void => {
      if (signal?.aborted) throw new Error('body_fetch_cancelled');
    };
    try {
      throwIfAborted();
      const getFullStarted = performance.now();
      let mime: Awaited<ReturnType<typeof messenger.messages.getFull>>;
      try {
        mime = await messenger.messages.getFull(apiMessageId, {
          decrypt: false,
          decodeContent: true,
          decodeHeaders: true,
        });
      } finally {
        this.diagnostics.record?.('message.get-full', performance.now() - getFullStarted);
      }
      throwIfAborted();
      let extracted: IndexResults['mime'];
      const extractStarted = performance.now();
      try {
        extracted = await runIndexWork({ type: 'mime', mime }, signal);
        if (!extracted.isEncrypted && !extracted.hasAttachments && extracted.emptyBody) {
          throwIfAborted();
          mime = await messenger.messages.getFull(apiMessageId, {
            decrypt: false,
            decodeContent: true,
            decodeHeaders: true,
          });
          throwIfAborted();
          extracted = await runIndexWork({ type: 'mime', mime }, signal);
          if (
            !extracted.isEncrypted &&
            !extracted.hasAttachments &&
            extracted.emptyBody &&
            mime.contentType === 'message/rfc822' &&
            (document.headerMessageId || document.subject || document.fromValues.length) &&
            !['message-id', 'subject', 'from'].some((key) => mime.headers?.[key]?.length)
          ) {
            return {
              ...base,
              values: headerValues(document),
              bodyFingerprint: null,
              bodyState: { kind: 'unavailable', checkedAtMs: Date.now() },
            };
          }
        }
      } catch (error) {
        throwIfAborted();
        if (error instanceof Error && error.message === 'body_fetch_cancelled') throw error;
        this.diagnostics.record?.('body.extract', performance.now() - extractStarted);
        return {
          ...base,
          values: headerValues(document),
          bodyState: { kind: 'failed', errorCode: 'mime_extract_failed', checkedAtMs: Date.now() },
          bodyFingerprint: null,
        };
      }
      this.diagnostics.record?.('body.extract', performance.now() - extractStarted);
      const threadHeaders = readThreadHeaders(mime, document);
      if (extracted.isEncrypted)
        return {
          ...base,
          values: headerValues(document),
          threadHeaders,
          bodyState: { kind: 'encrypted', checkedAtMs: Date.now() },
          bodyFingerprint: null,
        };
      const values = [...headerValues(document), ...extracted.values];
      const normalizeStarted = performance.now();
      throwIfAborted();
      const files =
        includeFiles && extracted.hasAttachments
          ? await extractAttachmentTexts(mime, apiMessageId, signal)
          : { texts: [], skipped: 0, transientFailures: 0 };
      for (const [index, file] of files.texts.entries()) {
        values.push({
          field: 'file',
          valueId: 'file:' + index,
          sourceName: file.name,
          literalText: file.text,
          normalizedText: file.normalizedText,
        });
      }
      this.diagnostics.record?.('body.normalize', performance.now() - normalizeStarted);
      throwIfAborted();
      if (files.transientFailures > 0) {
        return {
          ...base,
          threadHeaders,
          values,
          ...(files.skipped ? { skippedFiles: files.skipped } : {}),
          bodyState: {
            kind: 'failed',
            errorCode: 'attachment_fetch_failed',
            checkedAtMs: Date.now(),
          },
          bodyFingerprint: extracted.bodyFingerprint,
        };
      }
      return {
        ...base,
        threadHeaders,
        values,
        ...(!extracted.hasAttachments && extracted.emptyBody ? { emptyBodyChecked: true } : {}),
        ...(files.skipped ? { skippedFiles: files.skipped } : {}),
        bodyState: { kind: 'ready', indexedAtMs: Date.now() },
        bodyFingerprint: extracted.bodyFingerprint,
      };
    } catch (error) {
      throwIfAborted();
      if (error instanceof Error && error.message === 'body_fetch_cancelled') throw error;
      return {
        ...base,
        values: headerValues(document),
        bodyState: { kind: 'failed', errorCode: 'get_full_failed', checkedAtMs: Date.now() },
        bodyFingerprint: null,
      };
    }
  }
}
