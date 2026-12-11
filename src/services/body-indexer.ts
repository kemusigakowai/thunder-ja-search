import { readThreadHeaders } from '../search/threads';
import type {
  DocumentRecord,
  IndexedFieldValue,
  IndexedTextRecord,
  ThreadHeaders,
} from '../domain/models';
import { runIndexWork } from './index-worker-client';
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

  private async measure<T>(stage: BodyIndexStage, operation: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await operation();
    } finally {
      this.diagnostics.record?.(stage, performance.now() - start);
    }
  }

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
    let errorCode = 'get_full_failed';
    const readMime = async () => {
      throwIfAborted();
      errorCode = 'get_full_failed';
      const mime = await this.measure('message.get-full', () =>
        messenger.messages.getFull(apiMessageId, {
          decrypt: false,
          decodeContent: true,
          decodeHeaders: true,
        }),
      );
      throwIfAborted();
      errorCode = 'mime_extract_failed';
      const extracted = await this.measure('body.extract', () =>
        runIndexWork({ type: 'mime', mime }, signal),
      );
      throwIfAborted();
      return { mime, extracted };
    };
    try {
      let { mime, extracted } = await readMime();
      if (!extracted.isEncrypted && !extracted.hasAttachments && extracted.emptyBody) {
        ({ mime, extracted } = await readMime());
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
      throwIfAborted();
      let files: Awaited<ReturnType<typeof extractAttachmentTexts>> = {
        texts: [],
        skipped: 0,
        transientFailures: 0,
      };
      if (includeFiles && extracted.hasAttachments) {
        errorCode = 'attachment_fetch_failed';
        files = await this.measure('body.normalize', () =>
          extractAttachmentTexts(mime, apiMessageId, signal),
        );
      }
      for (const [index, file] of files.texts.entries()) {
        values.push({
          field: 'file',
          valueId: 'file:' + index,
          sourceName: file.name,
          literalText: file.text,
          normalizedText: file.normalizedText,
        });
      }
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
        bodyState: { kind: 'failed', errorCode, checkedAtMs: Date.now() },
        bodyFingerprint: null,
      };
    }
  }
}
