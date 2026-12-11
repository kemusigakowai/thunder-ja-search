import { restoreFilterOption } from './search-view';
import type { UiSettings } from '../shared/view-models';
import { QueryPills } from './query-pills';
import { quoteTerm } from '../../search/structured-query';
import { RecentSearchActions } from './recent-searches';
import type { SearchField } from '../../domain/models';
import type { SearchPlaces } from './search-places';
import { QueryTools, formatQueryToken } from './search-query-tools';
import { bindRelatedPosition, type RelatedAction } from './related-search';
import type { ParsedQuery } from '../../domain/models';
import { message, requireElement } from '../shared/dom';

const selectIds = [
  'filter-folder',
  'filter-read',
  'filter-flagged',
  'filter-attachment',
  'search-mode',
] as const;
export class SearchConditions {
  private readonly query;
  private readonly pills;
  currentQuery: ParsedQuery | null = null;
  currentStructured: ReturnType<QueryPills['prepare']>['structured'] = null;
  get text(): string {
    return this.pills.text;
  }

  private readonly previous: {
    text: string;
    structured: ReturnType<QueryPills['prepare']>['structured'];
    filters: { value: string; account: string | undefined }[];
    contacts: boolean;
    tabOptions: { checked: boolean; override: string | null }[];
    targetFields?: readonly SearchField[];
    summary: string;
  }[] = [];
  private readonly recent;
  private readonly tools;
  private readonly contacts;
  private readonly romaji;
  private readonly selects;
  private readonly tabOptions;

  constructor(
    private readonly doc: Document,
    private readonly search: (showAll?: boolean) => void,
    signal: AbortSignal,
    private readonly places: SearchPlaces,
    defaults: Pick<
      UiSettings,
      'defaultUseRomaji' | 'defaultExcludeQuotes' | 'defaultExcludeSignatures'
    >,
  ) {
    const input = (id: string) => requireElement(doc, id, HTMLInputElement);
    const select = (id: string) => requireElement(doc, id, HTMLSelectElement);
    this.query = input('query');
    this.pills = new QueryPills(doc, this.query, () => this.search(), signal);
    bindRelatedPosition(doc, signal);
    this.tools = new QueryTools(
      doc,
      this.query,
      () => this.search(),
      () => this.text,
      (text) => this.pills.setText(text),
      signal,
    );
    this.contacts = input('use-contacts');
    this.romaji = input('use-romaji');
    const session = doc.defaultView?.sessionStorage;
    this.tabOptions = (
      [
        ['use-romaji', 'thunder-ja-search.romaji', defaults.defaultUseRomaji],
        ['exclude-quotes', 'thunder-ja-search.exclude-quotes', defaults.defaultExcludeQuotes],
        [
          'exclude-signatures',
          'thunder-ja-search.exclude-signatures',
          defaults.defaultExcludeSignatures,
        ],
      ] as const
    ).map(([id, key, initial]) => {
      const control = input(id);
      const override = session?.getItem(key);
      control.checked = override === 'true' || (override !== 'false' && initial === true);
      control.addEventListener('change', () => session?.setItem(key, String(control.checked)), {
        signal,
      });
      return { control, key };
    });
    this.selects = selectIds.map(select);
    const view = doc.defaultView;
    if (!view) throw new Error('missing_ui_window');
    this.recent = new RecentSearchActions(
      doc,
      view.localStorage,
      signal,
      this.query,
      this.romaji,
      (query) => this.pills.restore(query),
      (text) => this.pills.setText(text),
      () => this.search(),
    );
    const click = (id: string, action: () => void) =>
      requireElement(doc, id, HTMLButtonElement).addEventListener('click', action, { signal });
    click('restore-query', () => {
      const previous = this.previous.pop();
      if (!previous) return;
      if (previous.structured) this.pills.restore(previous.structured);
      else this.pills.setText(previous.text);
      this.selects.forEach((s, i) => {
        const saved = previous.filters[i];
        if (saved) restoreFilterOption(s, saved.value, saved.account);
      });
      this.tabOptions.forEach(({ control, key }, index) => {
        const saved = previous.tabOptions[index];
        if (!saved) return;
        control.checked = saved.checked;
        if (saved.override === null) session?.removeItem(key);
        else session?.setItem(key, saved.override);
      });
      this.contacts.checked = previous.contacts && !this.contacts.disabled;
      this.places.restore(previous.targetFields);
      this.updateBackButton();
      this.query.focus();
      this.search(true);
    });
  }

  prepareDraft() {
    return this.pills.prepare();
  }

  clearQuery(): void {
    this.pills.setText('');
    this.tools.sync();
  }

  confirmInput(): void {
    this.pills.commitDraft();
  }

  setIdle(show: boolean): void {
    this.recent.setIdle(show);
  }

  remember(text: string): void {
    this.recent.remember(
      text,
      text === this.text ? (this.currentStructured ?? undefined) : undefined,
    );
  }

  private updateBackButton(): void {
    const back = requireElement(this.doc, 'restore-query', HTMLButtonElement);
    const previous = this.previous.at(-1);
    back.hidden = !previous;
    if (previous) {
      const characters = Array.from(previous.summary);
      const summary =
        characters.length > 80 ? characters.slice(0, 79).join('') + '…' : previous.summary;
      back.title = message('searchRestoreLabel', summary);
      back.setAttribute('aria-label', back.title);
    } else {
      back.removeAttribute('title');
      back.removeAttribute('aria-label');
    }
  }

  refine(kind: RelatedAction | 'all-folders', value: string): void {
    const fields = this.places.fields;
    this.previous.push({
      text: this.text,
      structured: this.pills.prepare().structured,
      filters: this.selects.map((s) => ({
        value: s.value,
        account: s.selectedOptions[0]?.dataset.accountScope,
      })),
      contacts: this.contacts.checked,
      tabOptions: this.tabOptions.map(({ control, key }) => ({
        checked: control.checked,
        override: this.doc.defaultView?.sessionStorage.getItem(key) ?? null,
      })),
      ...(fields ? { targetFields: fields } : {}),
      summary:
        [
          this.text.trim(),
          ...this.selects
            .slice(0, 4)
            .filter((select) => select.value)
            .map((select) => select.selectedOptions[0]?.textContent ?? select.value),
          this.places.summary,
        ]
          .filter(Boolean)
          .join('・') || message('searchAllMessages'),
    });
    if (this.previous.length > 30) this.previous.shift();
    if (kind === 'all-folders')
      requireElement(this.doc, 'filter-folder', HTMLSelectElement).value = '';
    if (kind === 'append') this.pills.setText([this.text.trim(), value].filter(Boolean).join(' '));
    if (kind === 'replace') {
      this.pills.setText(value);
      for (const select of this.selects.slice(0, 4)) select.value = '';
      this.places.restore(undefined);
    }
    this.updateBackButton();
    this.query.focus();
    this.search(true);
  }

  render() {
    this.tools.sync();
    const filters = this.selects
      .slice(0, 4)
      .filter((select) => select.value)
      .map((select) => ({
        label: select.selectedOptions[0]?.textContent ?? select.value,
        edit: () => {
          const toggle = requireElement(this.doc, 'toggle-filters', HTMLButtonElement);
          if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
          select.focus();
        },
        remove: () => {
          select.value = '';
        },
      }));
    this.pills.filters(filters);
    const source = this.text;
    const { parsed, structured } = this.pills.prepare();
    this.currentQuery = parsed.ok ? parsed.value : null;
    this.currentStructured = parsed.ok ? structured : null;
    return {
      parsed,
      terms: structured
        ? [
            ...structured.tokens.map((t) => formatQueryToken(t.field, t.value)),
            ...structured.freeTerms.map((v) => quoteTerm(v, true)),
          ].join(' ')
        : source.trim(),
    };
  }
}
