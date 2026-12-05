import { compactHtml } from './compact-html';
import { parse } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

const EXCLUDED_ELEMENTS = new Set(['head', 'script', 'style', 'template', 'noscript']);
const BLOCK_ELEMENTS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul',
]);

/** HTMLを構文木として読む。実行・DOM挿入・外部資源取得は行わない。 */
export class HtmlTextExtractor {
  extract(html: string): string {
    return this.extractBody(html).text;
  }

  extractBody(html: string): {
    text: string;
    quoteHeaderRanges: number[];
    quoteBodyRanges?: number[];
  } {
    const chunks: string[] = [];
    const ranges: number[] = [];
    const quotes: number[] = [];
    let quoteStart: number | null = null;
    let length = 0;
    let headerStart: number | null = null;
    const append = (chunk: string) => {
      chunks.push(chunk);
      length += chunk.length;
    };
    const appendBoundary = (): void => {
      if (chunks.length > 0 && chunks[chunks.length - 1] !== '\n') append('\n');
    };
    type Node = DefaultTreeAdapterMap['node'];
    const stack: (Node | null | 'end-header' | 'end-quote')[] = [parse(compactHtml(html))];
    while (stack.length) {
      const node = stack.pop();
      if (node === 'end-quote') {
        if (quoteStart !== null && length > quoteStart) quotes.push(quoteStart, length);
        quoteStart = null;
        continue;
      }
      if (node === 'end-header') {
        if (headerStart !== null && length > headerStart) ranges.push(headerStart, length);
        headerStart = null;
        continue;
      }
      if (!node) {
        appendBoundary();
        continue;
      }
      if (node.nodeName === '#text' && 'value' in node) {
        append(node.value);
        continue;
      }
      const tag = 'tagName' in node ? node.tagName : null;
      if (
        (tag && EXCLUDED_ELEMENTS.has(tag)) ||
        ('attrs' in node && node.attrs.some((attr) => attr.name === 'hidden'))
      )
        continue;
      if (
        headerStart === null &&
        'attrs' in node &&
        node.attrs.some(
          ({ name, value }) =>
            (name === 'class' &&
              /(?:^|\s)(?:moz-cite-prefix|moz-email-headers-table|gmail_attr)(?:$|\s)/u.test(
                value,
              )) ||
            (name === 'id' && value.toLowerCase() === 'divrplyfwdmsg'),
        )
      ) {
        headerStart = length;
        stack.push('end-header');
      }
      if (
        quoteStart === null &&
        (tag === 'blockquote' ||
          ('attrs' in node &&
            node.attrs.some(
              (attr) => attr.name === 'class' && attr.value.split(/\s+/u).includes('gmail_quote'),
            )))
      ) {
        quoteStart = length;
        stack.push('end-quote');
      }
      if (tag === 'br') {
        append('\n');
        continue;
      }
      if (tag && BLOCK_ELEMENTS.has(tag)) {
        appendBoundary();
        stack.push(null);
      }
      if ('childNodes' in node)
        for (let i = node.childNodes.length - 1; i >= 0; i--) {
          const child = node.childNodes[i];
          if (child) stack.push(child);
        }
    }
    const all = chunks.join('');
    const text = all.replace(/^\n+|\n+$/gu, '');
    const offset = all.length - all.replace(/^\n+/u, '').length;
    const quoteHeaderRanges: number[] = [];
    for (let i = 0; i < ranges.length; i += 2) {
      const left = ranges[i],
        right = ranges[i + 1];
      if (left === undefined || right === undefined) continue;
      const start = Math.max(0, left - offset);
      const end = Math.min(text.length, right - offset);
      if (start < end) quoteHeaderRanges.push(start, end);
    }
    const quoteBodyRanges = quotes.map((n) => Math.min(text.length, Math.max(0, n - offset)));
    return { text, quoteHeaderRanges, ...(quoteBodyRanges.length ? { quoteBodyRanges } : {}) };
  }
}
