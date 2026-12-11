// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableJavaScriptEvaluation":false,"disableJavaScriptFileLoading":true,"disableCSSFileLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanupControllers, mountSearch } from './controller-harness';
import { localizePage } from '../../../src/ui/shared/dom';
import { localized } from './localized';
import { SearchConditions } from '../../../src/ui/search/search-conditions';
import { SearchPlaces } from '../../../src/ui/search/search-places';
import { recentStorageKey } from '../../../src/ui/search/recent-searches';

const html = readFileSync('public/search.html', 'utf8');
const sessions: AbortController[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.abort();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
  document.body.replaceChildren();
});

function element<T extends HTMLElement>(selector: string): T {
  const item = document.querySelector<T>(selector);
  if (!item) throw Error('Missing fixture element ' + selector);
  return item;
}

function mount() {
  vi.stubGlobal('messenger', { i18n: { getMessage: localized } });
  document.documentElement.innerHTML = html;
  localizePage(document);
  const listeners = new AbortController();
  sessions.push(listeners);
  const search = vi.fn();
  const query = element<HTMLInputElement>('#query');
  const places = new SearchPlaces(document, search, listeners.signal);
  const conditions = new SearchConditions(document, search, listeners.signal, places, {
    defaultUseRomaji: false,
    defaultExcludeQuotes: false,
    defaultExcludeSignatures: false,
  });
  return { conditions, search, query };
}

it('runs each idle shortcut with its corresponding filter or relative date query', () => {
  const { conditions, query, search } = mount();
  conditions.setIdle(true);
  expect(element('#idle-actions').hidden).toBe(false);
  for (const [quick, id, value] of [
    ['unread', 'filter-read', 'false'],
    ['flagged', 'filter-flagged', 'true'],
    ['attachment', 'filter-attachment', 'true'],
  ] as const) {
    element<HTMLButtonElement>('[data-quick="' + quick + '"]').click();
    const filter = element<HTMLSelectElement>('#' + id);
    expect(filter.value).toBe(value);
    filter.value = '';
  }
  element<HTMLButtonElement>('[data-quick="week"]').click();
  expect(query.value).toBe('');
  expect(conditions.text).toBe('期間：過去7日');
  element<HTMLButtonElement>('[data-quick="month30"]').click();
  expect(conditions.text).toBe('期間：過去30日');
  expect(search).toHaveBeenCalledTimes(5);
  conditions.setIdle(false);
  expect(element('#idle-actions').hidden).toBe(true);
});

it('keeps the eight most recent distinct search terms, reruns on one click, and clears only recent terms', () => {
  const { conditions, query, search } = mount();
  window.localStorage.setItem('other-preference', 'keep');
  for (const term of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'C', '  '])
    conditions.remember(term);
  conditions.setIdle(true);
  const recent = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-recent]'));
  expect(recent().map((b) => b.textContent)).toEqual(['C', 'I', 'H', 'G', 'F', 'E', 'D', 'B']);
  recent()[1]?.click();
  expect(query.value).toBe('I');
  expect(search).toHaveBeenCalledTimes(1);
  element<HTMLButtonElement>('#clear-recent').click();
  expect(window.localStorage.getItem(recentStorageKey)).toBeNull();
  expect(window.localStorage.getItem('other-preference')).toBe('keep');
  expect(element('#recent-section').hidden).toBe(true);
});

it('restores an 8,192-character query and ignores oversized or invalid history entries', () => {
  const { conditions, query, search } = mount();
  const term = 'あ'.repeat(8192);
  query.value = term;
  conditions.remember(term);
  conditions.remember(term + 'あ');
  conditions.remember('"unfinished');
  conditions.setIdle(true);
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-recent]'));
  expect(buttons.map((button) => button.title)).toEqual([term]);
  query.value = '';
  buttons[0]?.click();
  expect(query.value).toBe(term);
  expect(search).toHaveBeenCalledOnce();
});

it('announces the destination of each step back, including a query with filters alone', () => {
  const { conditions, query } = mount();
  const read = element<HTMLSelectElement>('#filter-read');
  read.value = 'false';
  if (read.selectedOptions[0]) read.selectedOptions[0].textContent = '未読のみ';
  conditions.refine('replace', '件名：人工');
  const back = element<HTMLButtonElement>('#restore-query');
  expect(back.title).toContain('未読のみ');
  conditions.refine('append', '期間：先月');
  expect(back.getAttribute('aria-label')).toBe('直前の検索に戻る（件名：人工）');
  back.click();
  expect(query.value).toBe('');
  expect(conditions.text).toBe('件名：人工');
  expect(back.title).toContain('未読のみ');
  back.click();
  expect(read.value).toBe('false');
  expect(back.hidden).toBe(true);
});

it('restores the romaji choice for recent terms, including legacy entries', () => {
  const { query, conditions } = mount();
  const box = element<HTMLInputElement>('#use-romaji');
  query.value = 'tanaka mitu';
  box.checked = true;
  conditions.remember(query.value);
  box.checked = false;
  conditions.setIdle(true);
  element<HTMLButtonElement>('[data-recent="tanaka mitu"]').click();
  expect(box.checked).toBe(true);
  window.localStorage.setItem(
    recentStorageKey,
    JSON.stringify([{ text: 'PDF', grammarVersion: 2 }]),
  );
  conditions.setIdle(false);
  conditions.setIdle(true);
  element<HTMLButtonElement>('[data-recent="PDF"]').click();
  expect(box.checked).toBe(false);
});

it('localizes accessible names and inserts the guide example exactly as displayed', () => {
  const { query, search, conditions } = mount();
  expect(element('#query-suggestions').getAttribute('aria-label')).toBe('検索項目の入力候補');
  expect(element('.romaji-option').title).toContain('tanaka mitu');
  const rule = element('[data-i18n-code="guideQuotes"]');
  expect(rule.textContent).toBe('空白を含む語句は "第1回 会議" のように半角の引用符で囲みます。');
  expect(rule.querySelector('code')?.textContent).toBe('"第1回 会議"');
  const example = element<HTMLButtonElement>('.guide-examples button:nth-child(2)');
  example.click();
  expect(query.value).toBe('');
  expect(conditions.text).toBe(example.querySelector('code')?.textContent);
  expect(search).toHaveBeenCalledTimes(1);
});

it('confirms pills outside composition, edits values and restores multiword literal free terms', () => {
  const { conditions, query } = mount();
  const key = (value: string) =>
    query.dispatchEvent(
      new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
    );
  query.value = '相手：田中 "二つ の語"';
  query.setSelectionRange(query.value.length, query.value.length);
  query.dispatchEvent(new Event('compositionstart'));
  key(' ');
  expect(document.querySelector('.query-pill')).toBeNull();
  query.dispatchEvent(new Event('compositionend'));
  key(' ');
  expect(document.querySelector('.query-pill')).toBeNull();
  query.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
  key(' ');
  expect(conditions.render().parsed).toMatchObject({
    value: { terms: [{ text: '田中' }, { text: '二つ の語' }] },
  });
  const edit = element<HTMLButtonElement>('.query-pill button');
  edit.click();
  const input = element<HTMLInputElement>('.query-pill input');
  input.value = '佐藤 太郎';
  input.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  expect(conditions.render().parsed).toMatchObject({
    value: { terms: [{ text: '佐藤 太郎' }, { text: '二つ の語' }] },
  });
  query.value = '';
  query.dispatchEvent(new Event('compositionstart'));
  key('Backspace');
  expect(document.querySelector('.query-pill')).not.toBeNull();
  query.dispatchEvent(new Event('compositionend'));
  query.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
  key('Backspace');
  expect(document.querySelector('.query-pill')).toBeNull();
});

it('builds fiscal-year and Japanese era period queries from the condition builder UI', () => {
  const { conditions, search } = mount();
  const builder = element<HTMLDetailsElement>('#condition-builder');
  builder.open = true;
  builder.dispatchEvent(new Event('toggle'));
  const period = element<HTMLSelectElement>('[data-condition="period"]');
  const labels = Array.from(period.options).map((o) => o.textContent);
  expect(labels).toContain('今年度');
  expect(labels).toContain('昨年度');
  period.value = '今年度';
  element<HTMLButtonElement>('#build-add').click();
  expect(conditions.text).toBe('期間：今年度');
  expect(conditions.render().parsed.ok).toBe(true);
  expect(search).toHaveBeenCalledTimes(1);
});

it.each(['今年', '2026/3', 'Ｒ８／３', '令和8年度'])(
  'edits the typed period %s in place',
  (value) => {
    const { query, conditions } = mount();
    query.value = '件名:会議 期間:' + value;
    const builder = element<HTMLDetailsElement>('#condition-builder');
    builder.open = true;
    builder.dispatchEvent(new Event('toggle'));
    const period = element<HTMLSelectElement>('[data-condition="period"]');
    expect(period.value).toBe(value);
    expect(period.selectedOptions[0]?.textContent).toBe(value);
    period.value = '昨年';
    element<HTMLButtonElement>('#build-add').click();
    expect(conditions.text).toBe('件名：会議 期間：昨年');
  },
);

it.each(['MacIntel', 'Win32'])(
  'uses the platform search modifier and allows slash on non-text controls on %s',
  async (platform) => {
    try {
      await mountSearch(false);
      const os = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
      try {
        const query = element<HTMLInputElement>('#query');
        const box = element<HTMLInputElement>('#use-romaji');
        const press = (key: string, options: KeyboardEventInit = {}) => {
          box.focus();
          const event = new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...options,
          });
          box.dispatchEvent(event);
          return event.defaultPrevented;
        };
        expect(press('k', { ctrlKey: true })).toBe(platform === 'Win32');
        expect(press('k', { metaKey: true })).toBe(platform === 'MacIntel');
        expect(press('k', { metaKey: true, ctrlKey: true })).toBe(false);
        expect(press('/')).toBe(true);
        expect(document.activeElement).toBe(query);
      } finally {
        os.mockRestore();
      }
    } finally {
      cleanupControllers();
    }
  },
);
