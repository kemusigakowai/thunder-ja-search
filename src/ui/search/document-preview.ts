import { MAX_PREVIEW_HIGHLIGHTS, type DocumentPreview } from '../../search/document-preview';
import { renderPreviewBody } from './preview-body';
import { renderHighlighted } from './search-view';
import { decodeHighlights, isObject, type SearchHit } from '../shared/view-models';
import { isTypingTarget, message, requireElement } from '../shared/dom';

export function decodeDocumentPreview(value: unknown): DocumentPreview | null {
  if (
    !isObject(value) ||
    typeof value.docId !== 'string' ||
    typeof value.subject !== 'string' ||
    typeof value.cc !== 'string' ||
    typeof value.bcc !== 'string' ||
    typeof value.legacyRecipients !== 'boolean' ||
    typeof value.sender !== 'string' ||
    typeof value.recipients !== 'string' ||
    typeof value.bodyState !== 'string' ||
    !(
      value.sentAtMs === null ||
      (typeof value.sentAtMs === 'number' && Number.isFinite(value.sentAtMs))
    ) ||
    !Array.isArray(value.attachments) ||
    !value.attachments.every((v) => typeof v === 'string') ||
    typeof value.text !== 'string' ||
    !Array.isArray(value.ranges) ||
    typeof value.onlyQuoted !== 'boolean' ||
    typeof value.firstMatch !== 'number'
  )
    return null;
  const ranges = [];
  let end = 0;
  for (const range of value.ranges) {
    if (
      !isObject(range) ||
      typeof range.startUtf16 !== 'number' ||
      typeof range.endUtf16 !== 'number' ||
      !Number.isSafeInteger(range.startUtf16) ||
      !Number.isSafeInteger(range.endUtf16) ||
      range.startUtf16 < end ||
      range.endUtf16 <= range.startUtf16 ||
      range.endUtf16 > value.text.length
    )
      return null;
    ranges.push({ startUtf16: range.startUtf16, endUtf16: range.endUtf16 });
    end = range.endUtf16;
  }
  if (
    !Number.isSafeInteger(value.firstMatch) ||
    (ranges.length
      ? value.firstMatch < 0 || value.firstMatch >= ranges.length
      : value.firstMatch !== -1)
  )
    return null;
  let headers;
  try {
    headers = {
      subjectHighlights: decodeHighlights(value.subjectHighlights, value.subject),
      senderHighlights: decodeHighlights(value.senderHighlights, value.sender),
      recipientsHighlights: decodeHighlights(value.recipientsHighlights, value.recipients),
      ccHighlights: decodeHighlights(value.ccHighlights, value.cc),
      bccHighlights: decodeHighlights(value.bccHighlights, value.bcc),
    };
  } catch {
    return null;
  }
  return {
    ...headers,
    docId: value.docId,
    subject: value.subject,
    sender: value.sender,
    recipients: value.recipients,
    cc: value.cc,
    bcc: value.bcc,
    legacyRecipients: value.legacyRecipients,
    sentAtMs: value.sentAtMs,
    attachments: value.attachments,
    text: value.text,
    bodyState: value.bodyState,
    ranges,
    ...(value.highlightsTruncated === true ? { highlightsTruncated: true } : {}),
    onlyQuoted: value.onlyQuoted,
    ...(value.onlySignature === true ? { onlySignature: true } : {}),
    firstMatch: value.firstMatch,
  };
}

export class PreviewPane {
  private selection = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private id = '';
  private retry = false;
  private marks: HTMLElement[][] = [];
  private current = -1;
  private readonly pane;
  private readonly title;
  private readonly meta;
  private readonly body;
  private readonly status;
  private readonly close;
  private readonly previous;
  private readonly next;
  private readonly openButton;
  private overlay = false;
  private explicitlyHidden = false;
  private readonly toggle;

  constructor(
    private readonly doc: Document,
    private readonly results: HTMLElement,
    private readonly read: (id: string) => Promise<DocumentPreview | null>,
    private readonly open: (id: string) => void,
    signal: AbortSignal,
  ) {
    const element = (id: string) => requireElement(doc, id, HTMLElement);
    const button = (id: string) => requireElement(doc, id, HTMLButtonElement);
    this.pane = element('document-preview');
    this.title = element('preview-title');
    this.meta = element('preview-meta');
    this.body = element('preview-body');
    this.status = element('preview-position');
    this.close = button('preview-close');
    this.next = button('preview-next');
    this.previous = button('preview-prev');
    this.openButton = button('preview-open');
    const toggle = (this.toggle = button('preview-toggle'));
    const events = { signal };
    const hide = () => {
      this.pane.hidden = true;
      this.overlay = false;
      this.setModal(false);
      this.pane.removeAttribute('aria-modal');
      this.pane.setAttribute('role', 'region');
      this.updateToggle();
    };
    this.close.addEventListener(
      'click',
      () => {
        const focus = this.selectedButton() ?? toggle;
        hide();
        focus.focus();
      },
      events,
    );
    const resize = () => {
      if (!this.wide()) {
        const restoreFocus = this.pane.contains(doc.activeElement);
        hide();
        if (restoreFocus) (this.selectedButton() ?? toggle).focus();
      } else if (this.overlay || (!this.explicitlyHidden && this.desktopDefault())) {
        this.show();
      }
    };
    for (const breakpoint of [960, 1280]) {
      doc.defaultView
        ?.matchMedia?.(`(min-width: ${breakpoint}px)`)
        .addEventListener('change', resize, events);
    }
    this.pane.hidden = !this.desktopDefault();
    this.updateToggle();
    toggle.addEventListener(
      'click',
      () => {
        if (!this.pane.hidden) {
          this.explicitlyHidden = true;
          hide();
          return;
        }
        this.explicitlyHidden = false;
        const first =
          this.selectedButton() ?? results.querySelector<HTMLButtonElement>('.result-open');
        if (first) first.click();
        else this.show();
      },
      events,
    );
    const openExternal = (event: MouseEvent) => {
      if (event.type === 'auxclick' && event.button !== 1) return;
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>('a.preview-link')
          : null;
      if (!link || !messenger.windows?.openDefaultBrowser) return;
      event.preventDefault();
      void messenger.windows.openDefaultBrowser(link.href).catch(() => {
        if (this.body.contains(link)) this.status.textContent = message('previewOpenLinkFailed');
      });
    };
    this.body.addEventListener('click', openExternal, events);
    this.body.addEventListener('auxclick', openExternal, events);
    this.next.addEventListener('click', () => this.jump(1), events);
    this.previous.addEventListener('click', () => this.jump(-1), events);
    this.openButton.addEventListener(
      'click',
      () => {
        if (this.id) this.open(this.id);
      },
      events,
    );
    results.addEventListener(
      'dblclick',
      (event) => {
        if (this.explicitlyHidden || !(event.target instanceof Element)) return;
        const row = event.target.closest('.result-open')?.closest<HTMLElement>('[data-doc-id]');
        if (row?.dataset.docId) this.open(row.dataset.docId);
      },
      events,
    );
    results.addEventListener(
      'focusin',
      (event) => {
        if (
          !this.pane.hidden &&
          this.wide() &&
          event.target instanceof Element &&
          event.target.matches('.result-open')
        ) {
          const id = event.target.closest<HTMLElement>('[data-doc-id]')?.dataset.docId;
          if (id) this.select(id, true);
        }
      },
      events,
    );
    doc.addEventListener(
      'keydown',
      (event) => {
        if (
          event.defaultPrevented ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          !(event.target instanceof Element)
        )
          return;
        if (doc.querySelector('dialog[open]')) return;
        const row = event.target.closest('.result-open');
        if (event.key === 'Enter' && row) {
          const id = row.closest<HTMLElement>('[data-doc-id]')?.dataset.docId;
          if (id) {
            event.preventDefault();
            this.open(id);
          }
          return;
        }
        if (this.pane.hidden) return;
        if (event.key === 'Escape' && (this.overlay || this.pane.contains(event.target))) {
          event.preventDefault();
          event.stopPropagation();
          if (this.overlay) this.close.click();
          else
            (
              this.selectedButton() ??
              results.querySelector<HTMLElement>('.result-open') ??
              doc.getElementById('query')
            )?.focus();
          return;
        }
        const local = Boolean(row) || this.pane.contains(event.target);
        if (event.key === 'F3' && (local || this.marks.length > 0)) {
          event.preventDefault();
          this.jump(event.shiftKey ? -1 : 1);
          return;
        }
        if (!local) return;
        if (event.key === 'Enter' && !event.target.closest('button, a') && this.id) {
          event.preventDefault();
          this.open(this.id);
        } else if (event.key.toLowerCase() === 'n' && !isTypingTarget(event.target)) {
          event.preventDefault();
          this.jump(event.shiftKey ? -1 : 1);
        } else if (this.overlay && event.key === 'Tab') {
          const focusable = Array.from(
            this.pane.querySelectorAll<HTMLElement>(
              'button:not(:disabled), a[href], [tabindex="0"]',
            ),
          );
          const first = focusable[0],
            last = focusable.at(-1);
          if (event.shiftKey && event.target === first) {
            event.preventDefault();
            last?.focus();
          } else if (!event.shiftKey && event.target === last) {
            event.preventDefault();
            first?.focus();
          }
        }
      },
      events,
    );
    signal.addEventListener(
      'abort',
      () => {
        this.selection++;
        clearTimeout(this.timer);
        if (this.overlay) this.setModal(false);
      },
      { once: true },
    );
  }

  private setModal(on: boolean) {
    for (const sibling of Array.from(this.pane.parentElement?.children ?? [])) {
      if (sibling instanceof HTMLElement && sibling !== this.pane) sibling.inert = on;
    }
  }
  private wide() {
    return (this.doc.defaultView?.innerWidth ?? 0) >= 960;
  }
  private desktopDefault() {
    return (this.doc.defaultView?.innerWidth ?? 0) >= 1280;
  }
  private updateToggle() {
    this.toggle.setAttribute('aria-pressed', String(!this.pane.hidden));
    this.toggle.setAttribute('aria-expanded', String(!this.pane.hidden));
    this.toggle.textContent = message(this.pane.hidden ? 'showPreview' : 'hidePreview');
  }
  activate(id: string) {
    if (this.explicitlyHidden) this.open(id);
    else this.select(id);
  }
  private selectedButton() {
    return this.results.querySelector<HTMLButtonElement>('[aria-current="true"].result-open');
  }
  reconcileSelection(hits: readonly SearchHit[]) {
    if (!this.id) return;
    const group = hits.find(
      (hit) =>
        hit.docId === this.id || hit.threadMembers?.some((member) => member.docId === this.id),
    );
    if (!group) {
      this.reset();
      return;
    }
    if (this.selectedButton()) return;
    const parent = Array.from(this.results.children).find(
      (row) => row instanceof HTMLElement && row.dataset.docId === group.docId,
    );
    if (group.docId !== this.id)
      parent?.querySelector<HTMLButtonElement>('.thread-badge[aria-expanded="false"]')?.click();
    const row = Array.from(this.results.querySelectorAll<HTMLElement>('[data-doc-id]')).find(
      (element) => element.dataset.docId === this.id,
    );
    row?.querySelector('.result-open')?.setAttribute('aria-current', 'true');
  }
  private show() {
    this.pane.hidden = false;
    this.updateToggle();
    if (this.overlay && this.wide()) {
      this.overlay = false;
      this.setModal(false);
      this.pane.removeAttribute('aria-modal');
      this.pane.setAttribute('role', 'region');
    }
    if (!this.wide()) {
      this.overlay = true;
      this.setModal(true);
      this.pane.setAttribute('role', 'dialog');
      this.pane.setAttribute('aria-modal', 'true');
      this.close.focus();
    }
  }
  reset() {
    this.selection++;
    clearTimeout(this.timer);
    this.id = '';
    this.marks = [];
    this.current = -1;
    this.title.textContent = message('previewTitle');
    this.meta.replaceChildren();
    this.body.textContent = message('previewEmptyPrompt');
    this.status.textContent = '';
    this.previous.disabled = this.next.disabled = this.openButton.disabled = true;
    this.selectedButton()?.removeAttribute('aria-current');
    if (this.overlay) this.close.click();
  }
  select(id: string, delayed = false) {
    if (!delayed) this.show();
    const focused = this.doc.activeElement?.closest<HTMLButtonElement>('.result-open');
    const button =
      focused && focused.closest<HTMLElement>('[data-doc-id]')?.dataset.docId === id
        ? focused
        : Array.from(this.results.querySelectorAll<HTMLElement>('[data-doc-id]'))
            .find((row) => row.dataset.docId === id)
            ?.querySelector<HTMLButtonElement>('.result-open');
    if (this.selectedButton() !== button) {
      this.selectedButton()?.removeAttribute('aria-current');
      button?.setAttribute('aria-current', 'true');
    }
    if (id === this.id && !this.timer && !this.retry) return;
    clearTimeout(this.timer);
    const version = ++this.selection;
    this.id = id;
    this.retry = false;
    this.meta.replaceChildren();
    this.body.textContent = message('previewLoading');
    this.title.textContent = button?.querySelector('.result-subject')?.textContent ?? '';
    this.marks = [];
    this.current = -1;
    this.status.textContent = '';
    this.next.disabled = this.previous.disabled = true;
    this.openButton.disabled = false;
    const folder = button?.querySelector<HTMLElement>('.result-folder')?.title ?? '';
    const load = async () => {
      this.timer = undefined;
      const preview = await this.read(id).catch(() => null);
      if (version !== this.selection) return;
      if (!preview || preview.docId !== id) {
        this.retry = true;
        this.body.textContent = message('previewFetchFailed');
        return;
      }
      this.title.replaceChildren();
      renderHighlighted(
        this.title,
        preview.subject || message('noSubject'),
        preview.subjectHighlights,
      );
      const headers = [
        [message('searchFieldFrom'), preview.sender, preview.senderHighlights],
        [
          preview.legacyRecipients ? message('previewLegacyRecipients') : message('searchFieldTo'),
          preview.recipients,
          preview.recipientsHighlights,
        ],
        [message('previewHeaderCc'), preview.cc, preview.ccHighlights],
        [message('previewHeaderBcc'), preview.bcc, preview.bccHighlights],
        [
          message('dateLabel'),
          preview.sentAtMs === null ? '' : new Date(preview.sentAtMs).toLocaleString('ja-JP'),
        ],
        [message('searchFieldFolder'), folder],
      ] as const;
      for (const [label, value, ranges] of headers) {
        if (!value) continue;
        const line = this.doc.createElement('div');
        line.append(label + '：');
        renderHighlighted(line, value, ranges);
        this.meta.append(line);
      }
      for (const name of preview.attachments) {
        const tag = this.doc.createElement('span');
        tag.className = 'preview-attachment';
        tag.textContent = name;
        this.meta.append(tag);
      }
      this.marks = renderPreviewBody(this.body, preview);
      this.previous.disabled = this.next.disabled = this.marks.length < 2;
      this.current = preview.firstMatch;
      this.status.dataset.quoted =
        (preview.onlyQuoted
          ? message('previewQuotedOnlyNote')
          : preview.onlySignature
            ? message('signatureBodyMatch')
            : '') +
        (preview.highlightsTruncated
          ? message('previewTruncatedNote', String(MAX_PREVIEW_HIGHLIGHTS))
          : '');
      this.jump(0, true);
    };
    if (delayed) this.timer = setTimeout(() => void load(), 100);
    else void load();
  }
  private jump(delta: number, instant = false) {
    if (!this.marks.length) {
      this.pane.scrollTop = 0;
      this.status.textContent = message('previewNoBodyMatch');
      return;
    }
    for (const part of this.marks[this.current] ?? []) part.classList.remove('current-match');
    this.current = (this.current + delta + this.marks.length) % this.marks.length;
    const group = this.marks[this.current] ?? [];
    for (const part of group) part.classList.add('current-match');
    const mark = group[0];
    if (mark) {
      const pane = this.pane.getBoundingClientRect();
      const match = mark.getBoundingClientRect();
      const actions =
        this.pane.querySelector('.preview-actions')?.getBoundingClientRect().height ?? 0;
      const top =
        this.pane.scrollTop +
        match.top -
        pane.top +
        (match.height - this.pane.clientHeight - actions) / 2;
      if (instant || this.doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
        this.pane.scrollTop = top;
      else this.pane.scrollTo?.({ top, behavior: 'smooth' });
    }
    this.status.textContent =
      message('previewMatchPosition', [String(this.current + 1), String(this.marks.length)]) +
      (this.status.dataset.quoted ?? '');
  }
}
