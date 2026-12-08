import { MAX_TEXT, type FileFormat } from './attachment-decoder';
import { runIndexWork } from '../services/index-worker-client';
import type { MimePart } from '../domain/models';
import { attachmentParts } from './mime-text-extractor';

const MIB = 1024 * 1024;
function format(part: MimePart): FileFormat | undefined {
  const type = part.contentType.split(';')[0]?.trim().toLowerCase();
  if (type === 'application/pdf' || /\.pdf$/iu.test(part.name ?? '')) return 'pdf';
  if (
    type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    /\.docx$/iu.test(part.name ?? '')
  )
    return 'docx';
  if (type === 'text/plain' || type === 'text/csv' || /\.(txt|csv|tsv|md)$/iu.test(part.name ?? ''))
    return 'text';
  return undefined;
}
const PERMANENT_ATTACHMENT_ERRORS = new Set([
  'pdf_page_limit',
  'pdf_text_limit',
  'pdf_no_text',
  'word_text_limit',
  'word_text_unavailable',
]);

export async function extractAttachmentTexts(
  mime: MimePart,
  messageId: number,
  signal?: AbortSignal,
): Promise<{
  texts: { name: string; text: string; normalizedText: string }[];
  skipped: number;
  transientFailures: number;
}> {
  const texts: { name: string; text: string; normalizedText: string }[] = [];
  let skipped = 0;
  let transientFailures = 0;
  let bytesRead = 0;
  let textLength = 0;
  let attempts = 0;
  for (const part of attachmentParts(mime)) {
    const kind = format(part);
    if (!kind) continue;
    if (
      ++attempts > 4 ||
      !part.partName ||
      !messenger.messages.getAttachmentFile ||
      (part.size ?? 0) > 4 * MIB ||
      bytesRead + (part.size ?? 0) > 8 * MIB
    ) {
      skipped++;
      continue;
    }
    try {
      signal?.throwIfAborted();
      const file = await messenger.messages.getAttachmentFile(messageId, part.partName);
      bytesRead += file.size;
      if (file.size > 4 * MIB || bytesRead > 8 * MIB) {
        skipped++;
        continue;
      }
      const { text, normalizedText } = await runIndexWork(
        {
          type: 'attachment',
          kind,
          file,
          pdfBase: kind === 'pdf' ? messenger.runtime.getURL('pdf/') : '',
        },
        signal,
      );
      if (textLength + text.length > MAX_TEXT) {
        skipped++;
        continue;
      }
      textLength += text.length;
      texts.push({ name: part.name || file.name, text, normalizedText });
    } catch (error) {
      if (signal?.aborted) throw new Error('body_fetch_cancelled');
      if (error instanceof Error && PERMANENT_ATTACHMENT_ERRORS.has(error.message)) {
        skipped++;
      } else {
        transientFailures++;
      }
    }
  }
  return { texts, skipped, transientFailures };
}
