import { relatedAliasControl } from '../shared/custom-alias-controls';
import type { SearchMode, SearchTerm } from '../../domain/models';
import { normalizeText } from '../../search/text-normalizer';
import type { SearchHit } from '../shared/view-models';
import { isTypingTarget, message } from '../shared/dom';
import { formatQueryToken } from './search-query-tools';

export type RelatedAction = 'append' | 'replace';
type Refine = (kind: RelatedAction, value: string) => void;
function topic(subject: string): string {
  return subject
    .trim()
    .replace(/^(?:(?:(?:re|fw|fwd)(?:\s*\[\d+\])?\s*[:：]|【[^】]*】|\[[^\]]*\])\s*)+/iu, '')
    .trim();
}

function relatedChoices(hit: SearchHit, terms: readonly SearchTerm[], mode: SearchMode) {
  const choices: { label: string; action: RelatedAction; query: string }[] = [];
  const add = (
    label: string,
    action: RelatedAction,
    field: 'from' | 'person' | 'subject',
    value: string,
    excluded = false,
  ) => {
    if (
      !value ||
      terms.some(
        (term) =>
          term.field === field &&
          Boolean(term.excluded) === excluded &&
          normalizeText(term.text, mode) === normalizeText(value, mode),
      )
    )
      return;
    choices.push({
      label,
      action,
      query: formatQueryToken(excluded ? 'exclude-from' : field, value),
    });
  };
  const senders = [...new Set((hit.senderAddresses ?? []).filter(Boolean))];
  const sender = senders[0];
  if (sender) {
    const who = senders.length > 1 ? sender : message('relatedSender');
    add(message('relatedFrom', who), 'append', 'from', sender);
    add(message('relatedExcludeFrom', who), 'append', 'from', sender, true);
    add(message('relatedPerson', who), 'replace', 'person', sender);
  }
  add(message('relatedSameSubject'), 'replace', 'subject', topic(hit.subject));
  return choices;
}

export function bindRelatedPosition(doc: Document, signal: AbortSignal): void {
  const reposition = () =>
    doc.querySelector('.related-panel:popover-open')?.dispatchEvent(new Event('reposition'));
  doc.getElementById('result-pane')?.addEventListener('scroll', reposition, { signal });
  doc.defaultView?.addEventListener('resize', reposition, { signal });
}

export function relatedButton(
  doc: Document,
  hit: SearchHit,
  refine: Refine,
  terms: readonly SearchTerm[],
  mode: SearchMode,
  nested = false,
): HTMLElement | null {
  const choices = relatedChoices(hit, terms, mode);
  const addresses = [
    ...new Set([...(hit.senderAddresses ?? []), ...(hit.recipientAddresses ?? [])]),
  ];
  if (!choices.length && !addresses.length) return null;
  const box = doc.createElement('div');
  box.className = 'result-actions';
  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.className = 'related-trigger';
  trigger.textContent = message('relatedSearch');
  trigger.setAttribute(
    'aria-label',
    message('relatedMenuLabel', hit.subject || message('noSubject')),
  );
  trigger.setAttribute('aria-expanded', 'false');
  const panel = doc.createElement('div');
  panel.popover = 'auto';
  panel.className = 'related-panel';
  panel.id = (nested ? 'thread-related-' : 'related-') + hit.docId;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', message('relatedSearch'));
  trigger.setAttribute('aria-controls', panel.id);
  trigger.popoverTargetElement = panel;
  box.append(trigger, panel);
  const position = () => {
    const w = doc.documentElement.clientWidth,
      h = doc.documentElement.clientHeight;
    const rect = trigger.getBoundingClientRect();
    const below = h - rect.bottom - 8,
      above = rect.top - 8;
    const top = below < Math.min(panel.scrollHeight, 310) && above > below;
    panel.style.maxHeight = Math.max(50, top ? above : below) + 'px';
    panel.style.left =
      Math.max(4, Math.min(w - panel.offsetWidth - 4, rect.right - panel.offsetWidth)) + 'px';
    panel.style.top =
      (top ? Math.max(4, rect.top - panel.offsetHeight - 3) : rect.bottom + 3) + 'px';
  };
  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    if (panel.matches(':popover-open')) {
      panel.hidePopover();
      return;
    }
    panel.replaceChildren();
    for (const { label, action, query } of choices) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        panel.hidePopover();
        refine(action, query);
      });
      panel.append(button);
    }
    if (addresses.length) panel.append(relatedAliasControl(doc, addresses));
    panel.showPopover();
    trigger.setAttribute('aria-expanded', 'true');
    position();
    panel.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  });
  panel.addEventListener('reposition', () => {
    const pane = trigger.closest('#result-pane')?.getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    if (pane && (rect.bottom < pane.top || rect.top > pane.bottom)) panel.hidePopover();
    else position();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      panel.hidePopover();
      trigger.focus({ preventScroll: true });
      return;
    }
    if (
      isTypingTarget(event.target) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    const buttons = Array.from(
      panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
    ).filter((button) => !button.closest('[hidden]'));
    if (!buttons.length) return;
    const current = buttons.findIndex((button) => button === doc.activeElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = (current + 1) % buttons.length;
        break;
      case 'ArrowUp':
        next = ((current < 0 ? 0 : current) + buttons.length - 1) % buttons.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = buttons.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus();
  });
  panel.addEventListener('toggle', () => {
    if (!panel.matches(':popover-open')) {
      trigger.setAttribute('aria-expanded', 'false');
      panel.replaceChildren();
    }
  });
  return box;
}
