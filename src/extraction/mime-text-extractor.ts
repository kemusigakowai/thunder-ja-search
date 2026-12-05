import { HtmlTextExtractor } from './html-text-extractor.js';
import type { MimePart } from '../domain/models.js';

export interface ExtractedMimeText {
  readonly bodyTexts: readonly string[];
  readonly htmlQuoteBodies?: Record<number, readonly number[]>;
  readonly htmlQuoteHeaders?: Record<number, readonly number[]>;
  readonly attachmentNames: readonly string[];
  readonly hasAttachments: boolean;
  readonly isEncrypted: boolean;
}

function contentType(part: MimePart): string {
  return part.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
}

function headerValues(part: MimePart, name: string): readonly string[] {
  const headers = part.headers ?? {};
  return Object.entries(headers).flatMap(([key, values]) =>
    key.toLowerCase() === name ? [...values] : [],
  );
}

function isAttachment(part: MimePart): boolean {
  return (
    part.name !== undefined ||
    headerValues(part, 'content-disposition').some((value) =>
      /^\s*attachment(?:\s*;|\s*$)/iu.test(value),
    )
  );
}

/** 名前のない添付も判定する。最外層message/rfc822は添付に数えない。 */
export function hasMimeAttachments(mime: MimePart): boolean {
  const visit = (part: MimePart, isRoot: boolean): boolean =>
    isAttachment(part) ||
    (!isRoot && contentType(part) === 'message/rfc822') ||
    (part.parts ?? []).some((child) => visit(child, false));
  return visit(mime, true);
}

function isEncryptedPart(part: MimePart): boolean {
  const type = contentType(part);
  if (type === 'multipart/encrypted' || type === 'application/pgp-encrypted') return true;
  if (type === 'application/pkcs7-mime' || type === 'application/x-pkcs7-mime') {
    const parameters = [part.contentType, ...headerValues(part, 'content-type')].join(';');
    return !/smime-type\s*=\s*"?signed-data\b/iu.test(parameters);
  }
  return false;
}

function alternativeRank(part: MimePart): number {
  if (isAttachment(part)) return 0;
  const type = contentType(part);
  if (type === 'text/plain') return 2;
  if (type === 'text/html') return 1;
  if (type === 'message/rfc822') return 0;
  return Math.max(0, ...(part.parts ?? []).map(alternativeRank));
}

/** 復号済みMIMEから本文と添付名を抽出する。暗号化メールの本文は返さない。 */
export class MimeTextExtractor {
  constructor(private readonly htmlExtractor: HtmlTextExtractor = new HtmlTextExtractor()) {}

  extract(mime: MimePart): ExtractedMimeText {
    const attachmentNames: string[] = [];
    const hasAttachments = hasMimeAttachments(mime);
    // APIの最外層には暗号化状態がある。failではMIMEの子が省略される。
    let isEncrypted = mime.decryptionStatus !== undefined && mime.decryptionStatus !== 'none';
    const inspect = (part: MimePart, isRoot: boolean): void => {
      if (part.name) attachmentNames.push(part.name);
      // S/MIMEの暗号化本体にもsmime.p7m等の名前が付くため、添付判定より先に確認する。
      if (isEncryptedPart(part)) isEncrypted = true;
      if (!isRoot && (isAttachment(part) || contentType(part) === 'message/rfc822')) return;
      (part.parts ?? []).forEach((child) => inspect(child, false));
    };
    inspect(mime, true);
    if (isEncrypted) return { bodyTexts: [], attachmentNames, hasAttachments, isEncrypted: true };
    const bodyTexts: string[] = [];
    const htmlQuoteBodies: Record<number, readonly number[]> = {};
    const htmlQuoteHeaders: Record<number, readonly number[]> = {};
    const collect = (part: MimePart, isRoot: boolean): void => {
      if (isAttachment(part)) return;
      const type = contentType(part);
      // Thunderbirdの最外層message/rfc822は包みとして通す。添付メールは通さない。
      if (!isRoot && type === 'message/rfc822') return;
      if (type === 'text/plain') {
        // getFull(decodeContent:true)は正常な空本文でもbodyを省略する。
        bodyTexts.push(part.body ?? '');
        return;
      }
      if (type === 'text/html') {
        const { text, quoteHeaderRanges, quoteBodyRanges } = this.htmlExtractor.extractBody(
          part.body ?? '',
        );
        if (quoteBodyRanges?.length) htmlQuoteBodies[bodyTexts.length] = quoteBodyRanges;
        if (quoteHeaderRanges.length) htmlQuoteHeaders[bodyTexts.length] = quoteHeaderRanges;
        bodyTexts.push(text);
        return;
      }
      if (type === 'multipart/alternative') {
        let preferred: MimePart | null = null;
        let rank = 0;
        for (const child of part.parts ?? []) {
          const childRank = alternativeRank(child);
          if (childRank > rank) {
            preferred = child;
            rank = childRank;
          }
        }
        if (preferred !== null) collect(preferred, false);
        return;
      }
      (part.parts ?? []).forEach((child) => collect(child, false));
    };
    collect(mime, true);
    return {
      bodyTexts,
      attachmentNames,
      hasAttachments,
      isEncrypted: false,
      ...(Object.keys(htmlQuoteBodies).length ? { htmlQuoteBodies } : {}),
      ...(Object.keys(htmlQuoteHeaders).length ? { htmlQuoteHeaders } : {}),
    };
  }
}

/** 添付メールの内側と暗号化したパートに入らず、取得用のパート番号を保持する。 */
export function attachmentParts(root: MimePart): readonly MimePart[] {
  const files: MimePart[] = [];
  const visit = (part: MimePart, isRoot: boolean): void => {
    if (isEncryptedPart(part) || (part.decryptionStatus && part.decryptionStatus !== 'none'))
      return;
    if (!isRoot && contentType(part) === 'message/rfc822') return;
    if (isAttachment(part)) {
      files.push(part);
      return;
    }
    for (const child of part.parts ?? []) visit(child, false);
  };
  visit(root, true);
  return files;
}
