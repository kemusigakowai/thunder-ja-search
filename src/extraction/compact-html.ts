// Small emails go straight to parse5. Only remove payloads whose HTML context is unambiguous.
const MIN_HTML_SIZE = 32 * 1024;
const MIN_PAYLOAD = 1024;
const textOnlyTags = new Set([
  'title',
  'textarea',
  'iframe',
  'xmp',
  'noembed',
  'noframes',
  'noscript',
]);
const specialContexts = new Set(['svg', 'math', 'select', 'frameset', 'plaintext']);
const dataSources = new Set([
  'img',
  'input',
  'source',
  'video',
  'audio',
  'track',
  'embed',
  'iframe',
]);

export function compactHtml(html: string): string {
  if (html.length < MIN_HTML_SIZE || !/(?:<style|<script|data:)/iu.test(html)) return html;
  const tag = /<(\/?)([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/iy;
  const endOfTag = /[\t\n\f\r ]*\/?>/y;
  const attribute =
    /[\t\n\f\r ]+([^\s"'<>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
  const fragments: string[] = [];
  let retained = 0;
  function omit(from: number, to: number) {
    fragments.push(html.slice(retained, from));
    retained = to;
  }
  let pos = 0;
  while ((pos = html.indexOf('<', pos)) !== -1) {
    if (html.startsWith('<!--', pos)) {
      const close = html.indexOf('--', pos + 4);
      if (
        close < 0 ||
        html[close + 2] !== '>' ||
        html[pos + 4] === '>' ||
        html.startsWith('->', pos + 4)
      )
        return html;
      pos = close + 3;
      continue;
    }
    if (html.slice(pos, pos + 9).toLowerCase() === '<!doctype') {
      const close = html.indexOf('>', pos + 9);
      if (close < 0 || html.slice(pos + 9, close).includes('<')) return html;
      pos = close + 1;
      continue;
    }
    tag.lastIndex = pos;
    const match = tag.exec(html);
    if (!match) return html;
    const name = match[2]?.toLowerCase() ?? '';
    if (specialContexts.has(name)) return html;
    pos = tag.lastIndex;
    for (;;) {
      endOfTag.lastIndex = pos;
      if (endOfTag.test(html)) {
        pos = endOfTag.lastIndex;
        break;
      }
      attribute.lastIndex = pos;
      const attr = attribute.exec(html);
      if (!attr) return html;
      pos = attribute.lastIndex;
      const value = attr[2] ?? attr[3] ?? attr[4];
      if (
        !match[1] &&
        value &&
        value.length > MIN_PAYLOAD &&
        /^data:/iu.test(value) &&
        dataSources.has(name) &&
        /^(?:src|poster)$/iu.test(attr[1] ?? '')
      ) {
        const end = attr[4] === undefined ? pos - 1 : pos;
        omit(end - value.length + 5, end);
      }
    }
    if (match[1] || (!textOnlyTags.has(name) && name !== 'style' && name !== 'script')) continue;
    const closing = new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'ig');
    closing.lastIndex = pos;
    const end = closing.exec(html);
    if (!end) return html;
    endOfTag.lastIndex = closing.lastIndex;
    if (!endOfTag.test(html)) return html;
    if (name === 'style' || name === 'script') {
      // An escaped script may contain an apparent end tag before its actual end.
      if (name === 'script' && html.slice(pos, end.index).includes('<!--')) return html;
      if (end.index - pos > MIN_PAYLOAD) omit(pos, end.index);
    }
    pos = endOfTag.lastIndex;
  }
  if (!fragments.length) return html;
  fragments.push(html.slice(retained));
  return fragments.join('');
}
