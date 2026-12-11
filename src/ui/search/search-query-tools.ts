import { parseDateBoundary, periodBounds, queryPeriods } from '../../search/date-boundary';
import { isQueryPrefix, parseSearchQuery } from '../../search/query-parser';
import { message, requireElement } from '../shared/dom';

const prefixKeys: Readonly<Record<string, string>> = {
  subject: 'searchFieldSubject',
  body: 'searchFieldBody',
  person: 'queryPrefixPerson',
  from: 'searchFieldFrom',
  to: 'searchFieldTo',
  attachment: 'queryPrefixAttachment',
  file: 'queryPrefixFile',
  reading: 'queryPrefixReading',
  exclude: 'queryPrefixExclude',
  'exclude-from': 'queryPrefixExcludeFrom',
  'subject-state': 'queryPrefixSubjectState',
  period: 'searchPeriod',
  on: 'queryPrefixOn',
  after: 'searchAfter',
  until: 'searchUntil',
  before: 'queryPrefixBefore',
};

// Translations used as query syntax must round-trip through the parser.
function queryPrefix(field: string): string {
  const key = prefixKeys[field];
  const name = key && message(key);
  return name && isQueryPrefix(name, field) ? name : field;
}
export function formatQueryToken(prefix: string, value: string): string {
  const token = /[\s"\\]/u.test(value) ? '"' + value.replace(/["\\]/gu, '\\$&') + '"' : value;
  return prefix ? queryPrefix(prefix) + '：' + token : token;
}

function localDateString(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

type Control = HTMLInputElement | HTMLSelectElement;
type Span = { start: number; end: number; initial: string };

function insertExample(input: HTMLInputElement, example: string): void {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const left = input.value.slice(0, start);
  const right = input.value.slice(end);
  const insert = (/\S$/u.test(left) ? ' ' : '') + example + (/^\S/u.test(right) ? ' ' : '');
  input.setRangeText(insert, start, end, 'end');
}

/** 検索欄で入力した条件もフォームで編集する。ここで扱えない語句や重複条件は元のまま保つ。 */
export class QueryTools {
  private readonly builder;
  private readonly fields;
  private readonly suggestions;
  private readonly spans = new Map<Control, Span>();
  private source: string | null = null;

  constructor(
    private readonly doc: Document,
    private readonly query: HTMLInputElement,
    private readonly search: () => void,
    private readonly fullText: () => string,
    private readonly setText: (text: string) => void,
    signal: AbortSignal,
  ) {
    const events = { signal };
    this.builder = requireElement(doc, 'condition-builder', HTMLDetailsElement);
    this.fields = [...this.builder.querySelectorAll<Control>('[data-condition]')];
    for (const [name, value] of Object.entries(queryPeriods)) {
      const option = this.builder.querySelector<HTMLOptionElement>(
        `[data-condition="period"] option[value="${name}"]`,
      );
      if (option) option.value = value;
    }
    this.suggestions = requireElement(doc, 'query-suggestions', HTMLElement);
    this.builder.addEventListener(
      'toggle',
      () => {
        if (this.builder.open) this.sync();
        else this.source = null;
      },
      events,
    );
    this.builder.addEventListener(
      'keydown',
      (event) => {
        if (
          event.key === 'Enter' &&
          !event.isComposing &&
          event.keyCode !== 229 &&
          event.target instanceof HTMLInputElement &&
          event.target.type === 'text'
        ) {
          event.preventDefault();
          this.apply();
        }
      },
      events,
    );
    requireElement(doc, 'build-add', HTMLButtonElement).addEventListener(
      'click',
      () => this.apply(),
      events,
    );

    const guide = requireElement(doc, 'query-guide', HTMLDialogElement);
    const guideButton = requireElement(doc, 'open-query-guide', HTMLButtonElement);
    guideButton.addEventListener('click', () => guide.showModal(), events);
    requireElement(doc, 'close-query-guide', HTMLButtonElement).addEventListener(
      'click',
      () => guide.close(),
      events,
    );
    const table = requireElement(doc, 'guide-fields', HTMLElement);
    for (const field of Object.keys(prefixKeys)) {
      if (field === 'before') continue;
      const row = doc.createElement('tr');
      const jp = doc.createElement('td'),
        en = doc.createElement('td');
      jp.textContent = queryPrefix(field);
      en.textContent = field;
      row.append(jp, en);
      table.append(row);
    }
    guide.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof Element)) return;
        const example = event.target.closest('[data-example]')?.querySelector('code')?.textContent;
        if (!example) return;
        guide.close();
        insertExample(query, example);
        this.setText(this.fullText());
        this.hideSuggestions();
        query.focus();
        this.search();
      },
      events,
    );

    const suggest = () => this.suggest();
    query.addEventListener(
      'input',
      (event) => {
        if (event instanceof InputEvent && event.isComposing) this.hideSuggestions();
        else suggest();
      },
      events,
    );
    query.addEventListener('click', suggest, events);
    query.addEventListener('compositionstart', () => this.hideSuggestions(), events);
    query.addEventListener('compositionend', suggest, events);
    query.addEventListener(
      'keydown',
      (event) => {
        if (
          this.suggestions.hidden ||
          event.isComposing ||
          event.keyCode === 229 ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        const buttons = Array.from(this.suggestions.querySelectorAll('button'));
        const current = buttons.findIndex((button) => button.classList.contains('is-active'));
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          const next =
            event.key === 'ArrowDown' ? current + 1 : (current < 0 ? buttons.length : current) - 1;
          const active = buttons[(next + buttons.length) % buttons.length];
          for (const button of buttons) {
            button.classList.toggle('is-active', button === active);
            button.setAttribute('aria-selected', String(button === active));
          }
          if (active) query.setAttribute('aria-activedescendant', active.id);
        } else if (event.key === 'Tab' || (event.key === 'Enter' && current >= 0)) {
          buttons[Math.max(0, current)]?.click();
        } else if (event.key === 'Escape') {
          this.hideSuggestions();
        } else {
          return;
        }
        event.preventDefault();
        // Consume the choice before Enter can commit a pill or submit the form.
        event.stopImmediatePropagation();
      },
      { ...events, capture: true },
    );
    query.addEventListener(
      'keyup',
      (event) => {
        if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) && !event.isComposing)
          suggest();
      },
      events,
    );
    doc.addEventListener(
      'focusin',
      (event) => {
        if (
          event.target !== query &&
          event.target instanceof Node &&
          !this.suggestions.contains(event.target)
        )
          this.hideSuggestions();
      },
      events,
    );
  }

  sync(): void {
    if (!this.builder.open || this.source === this.fullText()) return;
    this.source = this.fullText();
    this.spans.clear();
    this.builder.querySelector('option[data-typed-period]')?.remove();
    for (const control of this.fields) control.value = '';
    parseSearchQuery(this.source, (start, end, prefix, raw) => {
      const control = this.fields.find((c) => c.dataset.condition === prefix);
      if (!control || this.spans.has(control)) return;
      let value = raw;
      if (prefix === 'after' || prefix === 'until') {
        const ms = parseDateBoundary(raw);
        if (ms === null) return;
        value = localDateString(new Date(ms));
      }
      if (prefix === 'period' && control instanceof HTMLSelectElement) {
        if (
          !Array.from(control.options).some((option) => option.value === value) &&
          periodBounds(value, new Date())
        ) {
          const option = this.doc.createElement('option');
          option.value = option.textContent = value;
          option.dataset.typedPeriod = '';
          control.append(option);
        }
      }
      control.value = value;
      if (control.value === value) this.spans.set(control, { start, end, initial: value });
    });
  }

  private apply(): void {
    this.sync();
    const start = this.fields.find((f) => f.dataset.condition === 'after')?.value;
    const until = this.fields.find((f) => f.dataset.condition === 'until');
    if (start && until?.value && start > until.value) {
      until.setCustomValidity(message('searchDateOrderInvalid'));
      until.reportValidity();
      until.setCustomValidity('');
      return;
    }
    const changes: { start: number; end: number; text: string }[] = [];
    const additions: string[] = [];
    for (const control of this.fields) {
      if (!control.reportValidity()) return;
      const span = this.spans.get(control);
      const value = control.value.trim();
      if (value === (span?.initial ?? '')) continue;
      const field = control.dataset.condition ?? '';
      const token = value ? formatQueryToken(field, value) : '';
      if (span) changes.push({ ...span, text: token });
      else if (token) additions.push(token);
    }
    let text = this.fullText();
    for (const edit of changes.sort((a, b) => b.start - a.start))
      text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    this.setText([text.trim(), ...additions].filter(Boolean).join(' '));
    this.builder.open = false;
    this.query.focus();
    this.search();
  }

  private hideSuggestions(): void {
    this.suggestions.hidden = true;
    this.query.setAttribute('aria-expanded', 'false');
    this.query.removeAttribute('aria-activedescendant');
    this.suggestions.replaceChildren();
  }

  private suggest(): void {
    this.hideSuggestions();
    const input = this.query;
    const caret = input.selectionStart;
    if (caret === null || input.selectionEnd !== caret || /^\S/u.test(input.value.slice(caret)))
      return;
    const left = input.value.slice(0, caret);
    // 引用符の中や既に値を入力している項目では通常の入力を優先する。
    let quoted = false;
    for (let i = 0; i < left.length; i++) {
      if (quoted && left[i] === '\\') i++;
      else if (left[i] === '"') quoted = !quoted;
    }
    if (quoted) return;
    const prefix = /(?:^|\s)([^\s"：:\\]+)$/u.exec(left)?.[1];
    if (!prefix) return;
    const options = Object.keys(prefixKeys)
      .flatMap((en) => {
        const jp = queryPrefix(en);
        if (!jp.startsWith(prefix) && !en.startsWith(prefix)) return [];
        return en === 'period'
          ? [
              formatQueryToken(en, queryPeriods.lastMonth),
              formatQueryToken(en, queryPeriods.pastWeek),
              jp + '：',
            ]
          : [jp + '：'];
      })
      .slice(0, 6);
    for (const [index, option] of options.entries()) {
      const item = this.doc.createElement('button');
      item.type = 'button';
      item.id = 'query-suggestion-' + index;
      item.tabIndex = -1;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', 'false');
      item.textContent = option;
      item.addEventListener('click', () => {
        input.setRangeText(option, caret - prefix.length, caret, 'end');
        this.hideSuggestions();
        input.focus();
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      this.suggestions.append(item);
    }
    this.suggestions.hidden = options.length === 0;
    input.setAttribute('aria-expanded', String(options.length > 0));
  }
}
