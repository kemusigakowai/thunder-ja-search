// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":false,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { DocumentPreview } from '../../../src/search/document-preview';
import { PreviewPane } from '../../../src/ui/search/document-preview';
import { renderPreviewBody } from '../../../src/ui/search/preview-body';
import { localized } from './localized';

const preview: DocumentPreview = {
  docId: '1',
  subject: '',
  sender: '',
  recipients: '',
  cc: '',
  bcc: '',
  legacyRecipients: false,
  sentAtMs: null,
  attachments: [],
  text: '',
  ranges: [],
  firstMatch: -1,
  onlyQuoted: false,
  bodyState: 'ready',
};
const html = readFileSync('public/search.html', 'utf8');
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('links only valid HTTP(S) text and preserves punctuation, titles and original UTF-16 offsets', () => {
  const wiki = 'https://ja.wikipedia.org/wiki/Thunderbird_(ソフトウェア)';
  const text = [
    '😀https://example.com。https://example.com、（https://example.com）',
    '(https://example.com). https://example.comをご確認ください',
    '［https://example.com］ “https://example.com” (https://example.comをご確認ください)',
    wiki + '。 [http://[::1]/a[1]].',
    'javascript:alert(1) data:text/html,abc file:///test https://trusted.example@evil.example/',
    'https://shop日本/catalog https://store.example/資料.pdf https://store.example/doc資料.pdf',
    'https://trusted.example利用者@evil.example/ https://www.日本.jp/ https://shop日本.jp/',
    'https://u:p@example.com/ https://[bad https://example.com/<script>alert(1)</script>',
  ].join('\n');
  const body = document.createElement('div');
  renderPreviewBody(body, { ...preview, text });
  expect(body.textContent).toBe(text);
  const links = Array.from(body.querySelectorAll('a'));
  expect(links.map((link) => link.textContent)).toEqual([
    ...Array<string>(8).fill('https://example.com'),
    wiki,
    'http://[::1]/a[1]',
    'https://example.com/',
  ]);
  for (const link of links) {
    expect(link.href).toBe(new URL(link.textContent).href);
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
  }
  expect(body.querySelector('script')).toBeNull();
});

it('groups marks across URL boundaries, cycles logical matches and operates links inside the overlay', async () => {
  const openDefaultBrowser = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('messenger', { i18n: { getMessage: localized }, windows: { openDefaultBrowser } });
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800);
  document.documentElement.innerHTML = html;
  const text = '前https://example.com後 次';
  const next = text.indexOf('次');
  const item = {
    ...preview,
    text,
    ranges: [
      { startUtf16: 0, endUtf16: next - 1 },
      { startUtf16: next, endUtf16: next + 1 },
    ],
    firstMatch: 1,
  };
  const open = vi.fn();
  const session = new AbortController();
  try {
    const pane = new PreviewPane(document, document.body, async () => item, open, session.signal);
    pane.select('1');
    await vi.waitFor(() =>
      expect(document.querySelector('#preview-position')?.textContent).toBe(
        localized('previewMatchPosition', ['2', '2']),
      ),
    );
    const current = () =>
      Array.from(document.querySelectorAll('#preview-body .current-match'), (m) => m.textContent);
    const link = document.querySelector<HTMLAnchorElement>('#preview-body a[href]');
    const close = document.getElementById('preview-close');
    if (!link || !close) throw Error('missing_preview_controls');
    const key = (target: Element, key: string, shiftKey = false) =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }),
      );
    expect(current()).toEqual(['次']);
    key(close, 'F3');
    expect(current()).toEqual(['前', 'https://example.com', '後']);
    expect(document.querySelector('#preview-position')?.textContent).toBe(
      localized('previewMatchPosition', ['1', '2']),
    );
    key(close, 'F3', true);
    expect(current()).toEqual(['次']);
    key(close, 'Tab', true);
    expect(document.activeElement).toBe(link);
    key(link, 'Tab');
    expect(document.activeElement).toBe(close);
    expect(key(link, 'Enter')).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(
      false,
    );
    expect(
      link.dispatchEvent(
        new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }),
      ),
    ).toBe(false);
    expect(openDefaultBrowser.mock.calls).toEqual([
      ['https://example.com/'],
      ['https://example.com/'],
    ]);
    vi.stubGlobal('messenger', { i18n: { getMessage: localized } });
    let nativeNavigation = false;
    document.addEventListener(
      'click',
      (event) => {
        nativeNavigation = !event.defaultPrevented;
        event.preventDefault();
      },
      { once: true },
    );
    link.click();
    expect(nativeNavigation).toBe(true);
  } finally {
    session.abort();
  }
});

it('moves visible matches from the query without taking its focus and respects native keyboard guards', async () => {
  vi.stubGlobal('messenger', { i18n: { getMessage: localized } });
  document.documentElement.innerHTML = html;
  const query = document.querySelector<HTMLInputElement>('#query');
  if (!query) throw Error('missing_query');
  const session = new AbortController();
  const press = (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    if (init.keyCode) Object.defineProperty(event, 'keyCode', { value: init.keyCode });
    query.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    const item = {
      ...preview,
      text: 'A B',
      firstMatch: 0,
      ranges: [
        { startUtf16: 0, endUtf16: 1 },
        { startUtf16: 2, endUtf16: 3 },
      ],
    };
    const pane = new PreviewPane(
      document,
      document.body,
      async (id) => (id === '1' ? item : { ...preview, docId: id }),
      vi.fn(),
      session.signal,
    );
    pane.select('1');
    const current = () => document.querySelector('#preview-body .current-match')?.textContent;
    await vi.waitFor(() => expect(current()).toBe('A'));
    query.focus();
    expect(press('F3')).toBe(true);
    expect(current()).toBe('B');
    expect(press('F3', { shiftKey: true })).toBe(true);
    expect(current()).toBe('A');
    expect(document.activeElement).toBe(query);
    for (const modifiers of [
      { isComposing: true },
      { keyCode: 229 },
      { altKey: true },
      { ctrlKey: true },
      { metaKey: true },
    ])
      expect(press('F3', modifiers)).toBe(false);
    expect(press('n')).toBe(false);
    expect(press('N', { shiftKey: true })).toBe(false);
    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    expect(press('F3')).toBe(false);
    dialog.remove();
    const panel = document.getElementById('document-preview');
    if (!panel) throw Error('missing_panel');
    panel.hidden = true;
    expect(press('F3')).toBe(false);
    panel.hidden = false;
    pane.select('2');
    await vi.waitFor(() => expect(current()).toBeUndefined());
    expect(press('F3')).toBe(false);
  } finally {
    session.abort();
  }
});
