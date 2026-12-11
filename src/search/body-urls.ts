// Stop at Japanese prose and punctuation. A parenthesized title in a path
// (e.g. Thunderbird_(ソフトウェア)) is a common unambiguous exception.
const urlTail =
  /(?:\([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ーa-z0-9_.-]+\)|[a-z0-9._~:/?#\[\]@!$&()*+,;=%-])+/iuy;
const fullAuthority = /[^/?#\s<>"。、！？「」『』【】（）［］“”‘’〈〉《》]+/uy;
const nonLinkableTail = /[^\s<>()（）［］“”‘’〈〉《》「」『』【】。、！？"'\x60]+/uy;
const letterStart = /[\p{L}\p{M}]/uy;
const letterPathContinuation = /[\p{L}\p{M}]+[./?#]/uy;
const proseSuffix = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+[)\].,;:!?'"]*$/u;
const wordStart = /^[\p{L}\p{M}\p{N}]/u;
const authorityDelimiter = /[/?#]/u;
const nonAsciiOrPercent = /[^\x21-\x7e]|%/u;

function trimUrlEnd(text: string): string {
  let parens = 0,
    brackets = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 40) parens++;
    else if (ch === 41) parens--;
    else if (ch === 91) brackets++;
    else if (ch === 93) brackets--;
  }
  let end = text.length;
  while (end) {
    const ch = text.charAt(end - 1);
    if (ch === ')' && parens < 0) parens++;
    else if (ch === ']' && brackets < 0) brackets++;
    else if (!'.,;:!?'.includes(ch)) break;
    end--;
  }
  return text.slice(0, end);
}

/** UTF-16 spans used for both URL-noise filtering and preview links.
 * Keep international or ambiguous URLs searchable as URLs without linking a partial host.
 */
export function* bodyUrls(text: string) {
  if (!text.includes('://')) return;
  let end = 0;
  for (const scheme of text.matchAll(/https?:\/\//giu)) {
    if (scheme.index < end) continue;
    const hostStart = scheme.index + scheme[0].length;
    urlTail.lastIndex = hostStart;
    const tail = urlTail.exec(text)?.[0] ?? '';
    const authorityEnd = tail.search(authorityDelimiter);
    const authority = authorityEnd < 0 ? tail : tail.slice(0, authorityEnd);
    fullAuthority.lastIndex = hostStart;
    const uncut = fullAuthority.exec(text)?.[0] ?? '';
    const suffix = uncut.slice(authority.length);
    // A bare ASCII host can be followed by Japanese prose. A following path or
    // domain separator indicates that the non-ASCII text is part of the URL.
    const prose = proseSuffix.test(suffix);
    const ambiguousHost =
      wordStart.test(suffix) &&
      (!prose ||
        authority.endsWith('.') ||
        authorityDelimiter.test(text.charAt(hostStart + uncut.length)));
    const tailEnd = hostStart + tail.length;
    let partialPath = false;
    if (
      tail.length > authority.length &&
      tailEnd < text.length &&
      text.charCodeAt(tailEnd) >= 0x80
    ) {
      if (tail.endsWith('/')) {
        letterStart.lastIndex = tailEnd;
        partialPath = letterStart.test(text);
      }
      if (!partialPath) {
        letterPathContinuation.lastIndex = tailEnd;
        partialPath = letterPathContinuation.test(text);
      }
    }
    const linkable =
      !partialPath &&
      !!authority &&
      !nonAsciiOrPercent.test(authority) &&
      !uncut.includes('@') &&
      !ambiguousHost;
    let candidate = tail;
    if (!linkable) {
      nonLinkableTail.lastIndex = hostStart;
      candidate = nonLinkableTail.exec(text)?.[0] ?? '';
    }
    const url = trimUrlEnd(scheme[0] + candidate);
    if (url.length <= scheme[0].length) continue;
    end = scheme.index + url.length;
    yield { start: scheme.index, end, text: url, linkable };
  }
}
