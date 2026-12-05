import type { IndexedFieldValue } from '../domain/models';

const header =
  /^(From|To|Cc|Date|Sent|Subject|Reply-To|差出人|送信者|宛先|送信日時|送信日|日時|件名)\s*[:：]/iu;
const addressHeader = /^(?:from|to|cc|reply-to|差出人|送信者|宛先)\s*[:：]/iu;
const separator =
  /^[-‐–—]{2,}\s*(?:original message|forwarded message|元のメッセージ|転送メッセージ)\s*[-‐–—]{2,}$/iu;
const date =
  /\d{4}[-/.年]\d{1,2}|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/iu;
const jpDateStart = /^\d{4}[-/.年]\d{1,2}/u;
const senderAtEnd = /(?:<[^\s<>@]+@[^\s<>@]+>|^\S+@\S+)\s*[:：]$/u;
const attributionEnd = /(?:\bwrote|(?:さんは|は)書きました)\s*[:：]\s*$/iu;

function attribution(line: string): boolean {
  if (line.length > 1000 || !date.test(line)) return false;
  if (/^On\s/iu.test(line)) return attributionEnd.test(line);
  return jpDateStart.test(line) && (attributionEnd.test(line) || senderAtEnd.test(line));
}

/** Return half-open UTF-16 ranges; removing one never joins the two surrounding phrases. */
export function plainQuoteHeaderRanges(text: string): number[] {
  if (
    !/(?:[-‐–—]{2}|wrote|書きました|@|from|subject|差出人|宛先|件名|送信日|(?:to|cc|date|sent|reply-to|日時)\s*[:：])/iu.test(
      text,
    )
  )
    return [];
  // Two reusable slots suffice for Outlook headers, continuations and split attributions.
  let offset = 0;
  let lf = text.indexOf('\n');
  let cr = text.indexOf('\r');
  const line = { start: 0, end: 0, value: '', quoted: false };
  const next = { ...line };
  const read = (slot: typeof line) => {
    slot.start = offset;
    const limit = Math.min(lf < 0 ? text.length : lf, cr < 0 ? text.length : cr);
    const raw = text.slice(offset, limit);
    slot.quoted = /^[ \t]*>/u.test(raw);
    slot.value = (slot.quoted ? raw.replace(/^(?:[ \t]*>[ \t]*)+/u, '') : raw).trim();
    offset = limit;
    if (cr >= 0 && offset === cr) {
      offset++;
      cr = text.indexOf('\r', offset);
    }
    if (lf >= 0 && offset === lf) {
      offset++;
      lf = text.indexOf('\n', offset);
    }
    slot.end = offset;
  };
  read(next);
  const advance = () => {
    line.start = next.start;
    line.end = next.end;
    line.value = next.value;
    line.quoted = next.quoted;
    read(next);
  };
  const ranges: number[] = [];
  let afterSeparator = false;
  let separatorStart: number | undefined;
  while (next.start < text.length) {
    advance();
    const { value } = line;
    if (separator.test(value)) {
      afterSeparator = true;
      separatorStart = line.start;
      continue;
    }
    if (!value && afterSeparator) continue;
    if (header.test(value)) {
      // Outlook sometimes starts its pasted headers directly with From / Sent / To.
      const outlook =
        addressHeader.test(value) &&
        value.includes('@') &&
        /^(?:sent|date|送信日時|送信日|日時)\s*[:：]/iu.test(next.value);
      if (line.quoted || afterSeparator || outlook) {
        ranges.push(separatorStart ?? line.start, line.end);
        separatorStart = undefined;
        if (outlook) afterSeparator = true;
        // A folded list of recipients belongs to the preceding address header.
        if (addressHeader.test(value)) {
          while (next.start < text.length) {
            if (
              !/^\s/u.test(text.charAt(next.start)) ||
              !/^(?:[^<>@,;]*<[^\s<>@]+@[^\s<>@]+>|[^\s<>@,;]+@[^\s<>@,;]+)\s*[,;]?$/u.test(
                next.value,
              )
            )
              break;
            ranges.push(next.start, next.end);
            advance();
          }
        }
        if (!next.value) afterSeparator = false;
        continue;
      }
    }
    afterSeparator = false;
    separatorStart = undefined;
    if (attribution(value)) {
      ranges.push(line.start, line.end);
      continue;
    }
    if (
      next.start < text.length &&
      next.quoted === line.quoted &&
      next.value.length <= 500 &&
      /^(?:On\s|\d{4}[-/.年]\d{1,2})/iu.test(value) &&
      value.length <= 500 &&
      (attributionEnd.test(next.value) || senderAtEnd.test(next.value)) &&
      attribution(value + ' ' + next.value)
    ) {
      ranges.push(line.start, next.end);
      advance();
    }
  }
  return ranges;
}

export function mergeHeaderRanges(ranges: readonly number[], extra: readonly number[]): number[] {
  const pairs: [number, number][] = [];
  for (const source of [ranges, extra])
    for (let i = 0; i < source.length; i += 2) {
      const start = source[i],
        end = source[i + 1];
      if (start !== undefined && end !== undefined) pairs.push([start, end]);
    }
  const merged: number[] = [];
  for (const [start, end] of pairs.sort((a, b) => a[0] - b[0])) {
    const last = merged.length - 1;
    const previous = merged[last];
    if (previous !== undefined && start <= previous) merged[last] = Math.max(previous, end);
    else if (start < end) merged.push(start, end);
  }
  return merged;
}

const parsedHeaders = new WeakMap<IndexedFieldValue, readonly number[]>();
export function bodyHeaderRanges(value: IndexedFieldValue): readonly number[] {
  if (value.quoteHeaderRanges) return value.quoteHeaderRanges;
  const cached = parsedHeaders.get(value);
  if (cached) return cached;
  const ranges = plainQuoteHeaderRanges(value.literalText);
  parsedHeaders.set(value, ranges);
  return ranges;
}

export function bodySegments(value: IndexedFieldValue): readonly string[] {
  const text = value.literalText;
  const ranges = bodyHeaderRanges(value);
  if (!ranges.length) return [text];
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    const end = ranges[i];
    const next = ranges[i + 1];
    if (end === undefined || next === undefined) break;
    if (start < end) parts.push(text.slice(start, end));
    start = next;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}
