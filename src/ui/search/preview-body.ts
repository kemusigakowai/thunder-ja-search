import { bodyUrls } from '../../search/body-urls';
import type { DocumentPreview } from '../../search/document-preview';
import { message } from '../shared/dom';

function* previewLinks(text: string) {
  for (const candidate of bodyUrls(text)) {
    if (!candidate.linkable) continue;
    try {
      const url = new URL(candidate.text);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password)
        yield { start: candidate.start, end: candidate.end, href: url.href };
    } catch {
      // Keep malformed URLs in the surrounding plain text.
    }
  }
}

/** Split a highlight at link boundaries, keeping every piece in its original match group. */
export function renderPreviewBody(body: HTMLElement, preview: DocumentPreview): HTMLElement[][] {
  const doc = body.ownerDocument;
  const fragment = doc.createDocumentFragment();
  const groups = preview.ranges.map((): HTMLElement[] => []);
  let offset = 0,
    rangeIndex = 0;
  function appendThrough(parent: DocumentFragment | HTMLElement, end: number) {
    while (offset < end) {
      const range = preview.ranges[rangeIndex];
      if (!range || offset < range.startUtf16) {
        const until = Math.min(end, range?.startUtf16 ?? end);
        parent.append(preview.text.slice(offset, until));
        offset = until;
      } else {
        const until = Math.min(end, range.endUtf16);
        const mark = doc.createElement('mark');
        mark.textContent = preview.text.slice(offset, until);
        groups[rangeIndex]?.push(mark);
        parent.append(mark);
        offset = until;
        if (offset === range.endUtf16) rangeIndex++;
      }
    }
  }

  for (const link of previewLinks(preview.text)) {
    appendThrough(fragment, link.start);
    const anchor = doc.createElement('a');
    anchor.className = 'preview-link';
    anchor.href = link.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    appendThrough(anchor, link.end);
    fragment.append(anchor);
  }
  appendThrough(fragment, preview.text.length);
  if (!preview.text)
    fragment.append(
      message(preview.bodyState === 'ready' ? 'previewBodyEmpty' : 'previewBodyMissing'),
    );
  body.replaceChildren(fragment);
  return groups;
}
