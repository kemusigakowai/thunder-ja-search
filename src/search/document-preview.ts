import { prepareHeaderMatches } from './header-matches';
import type {
  HighlightRange,
  ParsedQuery,
  SearchField,
  SearchMode,
  StoredDocument,
} from '../domain/models';
import { termSearchesField } from './document-matcher';
import type { BodyFilters } from './body-regions';
import { bodyMatches } from './body-matches';
import { prepareQuery } from './prepared-query';

export const MAX_PREVIEW_HIGHLIGHTS = 300;

export interface DocumentPreview {
  subjectHighlights?: readonly HighlightRange[];
  senderHighlights?: readonly HighlightRange[];
  recipientsHighlights?: readonly HighlightRange[];
  ccHighlights?: readonly HighlightRange[];
  bccHighlights?: readonly HighlightRange[];
  highlightsTruncated?: boolean;
  docId: string;
  subject: string;
  sender: string;
  recipients: string;
  cc: string;
  bcc: string;
  legacyRecipients: boolean;
  sentAtMs: number | null;
  attachments: string[];
  text: string;
  ranges: HighlightRange[];
  firstMatch: number;
  onlyQuoted: boolean;
  onlySignature?: boolean;
  bodyState: string;
}

export function createDocumentPreview(
  stored: StoredDocument,
  query: ParsedQuery,
  mode: SearchMode,
  targets?: readonly SearchField[],
  filters: BodyFilters = {},
  headerMatches = prepareHeaderMatches(query, mode, [], targets),
): DocumentPreview {
  const { document, content } = stored;
  const terms = prepareQuery(query, mode).filter(
    (t) => !t.excluded && termSearchesField(t, 'body', targets),
  );
  const bodies: string[] = [];
  const ranges: HighlightRange[] = [];
  let offset = 0,
    firstMatch = -1,
    best = Infinity,
    truncated = false,
    onlySignature = true;
  for (const value of content.values) {
    if (value.field !== 'body') continue;
    if (bodies.length) offset += 2;
    bodies.push(value.literalText);
    const result = bodyMatches(
      value,
      terms,
      mode,
      filters,
      MAX_PREVIEW_HIGHLIGHTS,
      content.normalizationVersion,
    );
    onlySignature &&= result.onlySignature;
    truncated ||= result.truncated || ranges.length + result.ranges.length > MAX_PREVIEW_HIGHLIGHTS;
    const previous = ranges.length;
    for (const r of result.ranges.slice(0, MAX_PREVIEW_HIGHLIGHTS - previous))
      ranges.push({ startUtf16: r.startUtf16 + offset, endUtf16: r.endUtf16 + offset });
    if (result.best && result.best.priority < best) {
      best = result.best.priority;
      const start = result.best.startUtf16 + offset,
        end = result.best.endUtf16 + offset;
      firstMatch = ranges.findIndex(
        (r, i) => i >= previous && r.startUtf16 <= start && end <= r.endUtf16,
      );
      if (firstMatch < 0) {
        if (ranges.length === MAX_PREVIEW_HIGHLIGHTS) ranges.pop();
        ranges.push({ startUtf16: start, endUtf16: end });
        firstMatch = ranges.length - 1;
      }
    }
    offset += value.literalText.length;
  }
  const sender = headerMatches.mailboxHeader(document, 'from', document.fromValues, '、');
  const to = (kind: 'to' | 'cc' | 'bcc') =>
    headerMatches.mailboxHeader(
      document,
      'to',
      document.toValues.filter((v) => (v.recipientKind ?? 'to') === kind),
      '、',
    );
  const recipients = to('to'),
    cc = to('cc'),
    bcc = to('bcc');
  return {
    docId: document.docId,
    subject: document.subject,
    sender: sender.text,
    recipients: recipients.text,
    cc: cc.text,
    bcc: bcc.text,
    subjectHighlights: headerMatches.subjectHighlights(document),
    senderHighlights: sender.ranges,
    recipientsHighlights: recipients.ranges,
    ccHighlights: cc.ranges,
    bccHighlights: bcc.ranges,
    legacyRecipients: document.toValues.some((v) => !v.recipientKind),
    sentAtMs: document.sentAtMs,
    attachments: [
      ...new Set(content.values.filter((v) => v.field === 'attachment').map((v) => v.literalText)),
    ],
    text: bodies.join('\n\n'),
    ranges,
    ...(truncated ? { highlightsTruncated: true } : {}),
    firstMatch: ranges.length ? Math.max(firstMatch, 0) : -1,
    onlyQuoted: best === 2,
    ...(ranges.length && onlySignature ? { onlySignature: true } : {}),
    bodyState: content.bodyState.kind,
  };
}
