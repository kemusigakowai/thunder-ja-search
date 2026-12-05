import { parseSearchQuery, parseStructuredQuery } from '../../search/query-parser';
import {
  type ConditionToken,
  type StructuredQuery,
  quoteTerm,
  splitQuery,
  tokenText,
} from '../../search/structured-query';
import { formatQueryToken } from './search-query-tools';
import { message, requireElement } from '../shared/dom';

export class QueryPills {
  private readonly group;
  private tokens: ConditionToken[] = [];
  private restoredDraft: { text: string; terms: string[] } | null = null;
  private composing = false;
  private ignoreUntil = 0;
  private readonly filterPills;
  private readonly conditionPills;
  private filterActions: readonly { label: string; edit: () => void; remove: () => void }[] = [];

  constructor(
    private readonly doc: Document,
    private readonly input: HTMLInputElement,
    private readonly search: () => void,
    signal: AbortSignal,
  ) {
    this.group = requireElement(doc, 'query-pills', HTMLElement);
    this.conditionPills = doc.createElement('span');
    this.filterPills = doc.createElement('span');
    this.conditionPills.className = this.filterPills.className = 'pill-group';
    this.group.replaceChildren(this.conditionPills, this.filterPills);
    const events = { signal };
    input.addEventListener(
      'compositionstart',
      () => {
        this.composing = true;
        this.ignoreUntil = 0;
      },
      events,
    );
    input.addEventListener(
      'compositionend',
      () => {
        this.composing = false;
        this.ignoreUntil = performance.now() + 220;
      },
      events,
    );
    input.addEventListener(
      'keyup',
      () => {
        this.ignoreUntil = 0;
      },
      events,
    );
    input.addEventListener(
      'keydown',
      (event) => {
        if (
          event.isComposing ||
          event.keyCode === 229 ||
          this.composing ||
          performance.now() < this.ignoreUntil ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey
        )
          return;
        if (event.key === 'Backspace' && !input.value) {
          const lastFilter = this.filterPills.querySelector<HTMLButtonElement>(
            '.query-pill:last-child .pill-remove',
          );
          if (lastFilter) {
            event.preventDefault();
            lastFilter.click();
          } else if (this.tokens.length) {
            event.preventDefault();
            this.tokens.pop();
            this.draw();
            search();
          }
        } else if (
          event.key === ' ' &&
          input.selectionStart === input.value.length &&
          this.commitDraft()
        ) {
          event.preventDefault();
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      },
      events,
    );
  }

  get text(): string {
    return [...this.tokens.map((t) => formatQueryToken(t.field, t.value)), this.input.value]
      .filter(Boolean)
      .join(' ');
  }
  prepare() {
    const freeTerms: string[] = [],
      tokens = [...this.tokens];
    if (this.restoredDraft?.text === this.input.value) freeTerms.push(...this.restoredDraft.terms);
    else {
      const parsed = parseSearchQuery(this.input.value, (_a, _b, field, value) => {
        if (field) tokens.push({ field, value });
        else freeTerms.push(value);
      });
      if (!parsed.ok) return { parsed, structured: null };
    }
    const structured = { tokens, freeTerms };
    return { parsed: parseStructuredQuery(structured), structured };
  }
  setText(text: string) {
    const structured = splitQuery(text);
    if (structured) this.restore(structured);
    else {
      this.tokens = [];
      this.input.value = text;
      this.draw();
    }
  }
  restore(query: StructuredQuery) {
    this.tokens = query.tokens.map((t) => ({ ...t }));
    this.input.value = query.freeTerms.map((v) => quoteTerm(v, true)).join(' ');
    this.restoredDraft = { text: this.input.value, terms: [...query.freeTerms] };
    this.draw();
  }
  commitDraft(): boolean {
    const draft = splitQuery(this.input.value);
    if (!draft?.tokens.length) return false;
    this.restore({ tokens: [...this.tokens, ...draft.tokens], freeTerms: draft.freeTerms });
    return true;
  }
  private create(label: string, edit: () => void, remove: () => void) {
    const pill = this.doc.createElement('span');
    pill.className = 'query-pill';
    const editButton = this.doc.createElement('button');
    editButton.type = 'button';
    editButton.textContent = label;
    editButton.title = message('pillEditTitle');
    editButton.addEventListener('click', edit);
    const del = this.doc.createElement('button');
    del.type = 'button';
    del.className = 'pill-remove';
    del.textContent = '×';
    del.setAttribute('aria-label', message('searchRemoveCondition', label));
    del.addEventListener('click', () => {
      remove();
      this.input.focus();
      this.search();
    });
    pill.append(editButton, del);
    return pill;
  }
  filters(filters: readonly { label: string; edit: () => void; remove: () => void }[]) {
    const previous = this.filterActions;
    this.filterActions = filters;
    if (
      previous.length === filters.length &&
      filters.every((filter, i) => filter.label === previous[i]?.label)
    )
      return;
    this.filterPills.replaceChildren(
      ...filters.map((filter, i) =>
        this.create(
          filter.label,
          () => this.filterActions[i]?.edit(),
          () => this.filterActions[i]?.remove(),
        ),
      ),
    );
  }
  private draw() {
    this.conditionPills.replaceChildren(...this.tokens.map((token) => this.tokenPill(token)));
  }

  private tokenPill(token: ConditionToken): HTMLElement {
    const label = formatQueryToken(token.field, token.value);
    const pill = this.create(
      label,
      () => {
        const editor = this.doc.createElement('input');
        editor.type = 'text';
        editor.value = token.value;
        editor.setAttribute('aria-label', message('pillEditValueLabel', label));
        let finished = false;
        let composing = false;
        let ignoreUntil = 0;
        const finish = (cancel: boolean, leaving = false) => {
          if (finished) return;
          const index = this.tokens.indexOf(token);
          if (index < 0) return;
          const value = editor.value.trim();
          const draft = { field: token.field, value };
          if (!cancel && value && !splitQuery(tokenText(draft))) {
            if (!leaving) {
              editor.setCustomValidity(message('pillInvalidValue'));
              editor.reportValidity();
              return;
            }
            cancel = true;
          }
          finished = true;
          const changed = !cancel && token.value !== value;
          if (changed) {
            if (value) this.tokens[index] = draft;
            else this.tokens.splice(index, 1);
          }
          const replacement = changed && !value ? null : this.tokenPill(changed ? draft : token);
          if (replacement) pill.replaceWith(replacement);
          else pill.remove();
          if (!leaving) {
            const destination = cancel ? replacement?.querySelector('button') : this.input;
            destination?.focus();
          }
          if (changed) this.search();
        };
        editor.addEventListener('input', () => editor.setCustomValidity(''));
        editor.addEventListener('compositionstart', () => {
          composing = true;
        });
        editor.addEventListener('compositionend', () => {
          composing = false;
          ignoreUntil = performance.now() + 220;
          if (!pill.contains(this.doc.activeElement)) finish(false, true);
        });
        editor.addEventListener('keyup', () => {
          ignoreUntil = 0;
        });
        pill.addEventListener('keydown', (event) => {
          if (
            event.isComposing ||
            event.keyCode === 229 ||
            composing ||
            performance.now() < ignoreUntil
          )
            return;
          if (event.key === 'Escape' || (event.key === 'Enter' && event.target === editor)) {
            event.preventDefault();
            event.stopPropagation();
            finish(event.key === 'Escape');
          }
        });
        const apply = this.doc.createElement('button');
        apply.type = 'button';
        apply.textContent = message('pillConfirm');
        apply.addEventListener('click', () => finish(false));
        pill.replaceChildren(editor, apply);
        editor.focus();
        editor.select();
        pill.addEventListener('focusout', (event) => {
          if (
            !composing &&
            !(event.relatedTarget instanceof Node && pill.contains(event.relatedTarget))
          )
            finish(false, true);
        });
      },
      () => {
        this.tokens = this.tokens.filter((item) => item !== token);
        pill.remove();
      },
    );
    return pill;
  }
}
