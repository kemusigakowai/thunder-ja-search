import { queryPeriods } from '../../search/date-boundary';
import { formatQueryToken } from './search-query-tools';
import {
  splitQuery,
  readStructuredQuery,
  type StructuredQuery,
} from '../../search/structured-query';
import { requireElement } from '../shared/dom';
import { MAX_QUERY_LENGTH_UTF16 } from '../../domain/limits';
import { isObject } from '../shared/view-models';

export const recentStorageKey = 'thunder-ja-search.recent.v1';
const limit = 8;
type RecentQuery = {
  text: string;
  grammarVersion: 1 | 2;
  romaji?: boolean;
  structuredQuery?: StructuredQuery;
};

/** 確定した検索語を新しい順に保存する。 */
export class RecentSearches {
  constructor(private readonly storage: Storage) {}

  list(): RecentQuery[] {
    try {
      const stored: unknown = JSON.parse(this.storage.getItem(recentStorageKey) ?? '[]');
      if (!Array.isArray(stored)) return [];
      return stored
        .filter(
          (value): value is RecentQuery =>
            isObject(value) &&
            typeof value.text === 'string' &&
            value.text.trim().length > 0 &&
            value.text.length <= MAX_QUERY_LENGTH_UTF16 &&
            (value.romaji === undefined || typeof value.romaji === 'boolean') &&
            (value.grammarVersion === 1 || value.grammarVersion === 2),
        )
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  remember(
    text: string,
    grammarVersion: 1 | 2,
    romaji = false,
    structuredQuery?: StructuredQuery,
  ): void {
    if (text.length > MAX_QUERY_LENGTH_UTF16) return;
    text = text.trim();
    if (!text) return;
    const structured = structuredQuery ?? splitQuery(text, grammarVersion);
    if (!structured) return;
    const previous = this.list();
    if (
      previous[0]?.text === text &&
      previous[0].grammarVersion === grammarVersion &&
      Boolean(previous[0].romaji) === romaji
    )
      return;
    const queries = [
      {
        text,
        grammarVersion,
        structuredQuery: structured,
        ...(romaji ? { romaji } : {}),
      },
      ...previous.filter((item) => item.text !== text),
    ].slice(0, limit);
    try {
      this.storage.setItem(recentStorageKey, JSON.stringify(queries));
    } catch {
      // 容量不足の場合も、確定した検索結果は通常どおり表示する。
    }
  }

  clear(): void {
    this.storage.removeItem(recentStorageKey);
  }
}

/** Idle-screen actions and cross-tab updates for recent search terms. */
export class RecentSearchActions {
  private readonly recent;
  private readonly idleActions;
  constructor(
    private readonly doc: Document,
    storage: Storage,
    signal: AbortSignal,
    private readonly query: HTMLInputElement,
    private readonly romaji: HTMLInputElement,
    restore: (value: StructuredQuery) => void,
    setText: (text: string) => void,
    search: () => void,
  ) {
    this.recent = new RecentSearches(storage);
    this.idleActions = requireElement(doc, 'idle-actions', HTMLElement);
    const select = (id: string) => requireElement(doc, id, HTMLSelectElement);
    this.idleActions.addEventListener(
      'click',
      (event) => {
        const button = event.target instanceof Element ? event.target.closest('button') : null;
        if (!button) return;
        if (button.id === 'clear-recent') {
          this.recent.clear();
          this.renderRecent();
          this.query.focus();
          return;
        }
        if (button.dataset.recent !== undefined) {
          const item = this.recent.list().find((v) => v.text === button.dataset.recent);
          if (!item) return;
          const structured =
            readStructuredQuery(item.structuredQuery) ?? splitQuery(item.text, item.grammarVersion);
          if (!structured) return;
          restore(structured);
          this.romaji.checked = button.dataset.romaji === 'true';
        } else {
          switch (button.dataset.quick) {
            case 'unread':
              select('filter-read').value = 'false';
              break;
            case 'flagged':
              select('filter-flagged').value = 'true';
              break;
            case 'attachment':
              select('filter-attachment').value = 'true';
              break;
            case 'month30':
              setText(formatQueryToken('period', queryPeriods.past30Days));
              break;
            case 'week':
              setText(formatQueryToken('period', queryPeriods.pastWeek));
              break;
            default:
              return;
          }
        }
        this.query.focus();
        search();
      },
      { signal },
    );

    doc.defaultView?.addEventListener(
      'storage',
      (event) => {
        if (!this.idleActions.hidden && (event.key === null || event.key === recentStorageKey))
          this.renderRecent();
      },
      { signal },
    );
  }

  setIdle(show: boolean): void {
    if (show && this.idleActions.hidden) this.renderRecent();
    this.idleActions.hidden = !show;
  }

  remember(text: string, structuredQuery?: StructuredQuery): void {
    this.recent.remember(text, 2, this.romaji.checked && !this.romaji.disabled, structuredQuery);
  }

  private renderRecent(): void {
    const container = requireElement(this.doc, 'recent-searches', HTMLElement);
    const buttons = this.recent.list().map(({ text, grammarVersion, romaji }) => {
      const button = this.doc.createElement('button');
      button.type = 'button';
      button.dataset.recent = text;
      if (romaji) button.dataset.romaji = 'true';
      button.dataset.grammar = String(grammarVersion);
      button.textContent = text;
      button.title = text;
      return button;
    });
    container.replaceChildren(...buttons);
    requireElement(this.doc, 'recent-section', HTMLElement).hidden = !buttons.length;
  }
}
