import { formatFolderDisplayName } from '../../domain/folder-display-name';
import type { HighlightRange, SearchMode, SearchTerm } from '../../domain/models';
import { relatedButton, type RelatedAction } from './related-search';
import { message } from '../shared/dom';
import type { FolderChoice, SearchHit } from '../shared/view-models';

/** 選択対象だけを検索条件へ提示する。検索するアカウントはフォルダー名に併記する。 */
export function renderSearchForm(
  folderSelect: HTMLSelectElement,
  folders: readonly FolderChoice[],
): void {
  const document = folderSelect.ownerDocument;
  const allOption = document.createElement('option');
  allOption.value = '';
  allOption.textContent = message('allFolders');
  folderSelect.replaceChildren(allOption);
  const selected = folders.filter((f) => f.isSelected);
  for (const [id, name] of new Map(
    selected.flatMap((f) => (f.accountId ? [[f.accountId, f.accountName] as const] : [])),
  )) {
    const option = document.createElement('option');
    option.value = 'account:' + id;
    while (selected.some((f) => f.folderKey === option.value)) option.value = ':' + option.value;
    option.dataset.accountScope = id;
    option.textContent = message('searchAllAccountFolders', name);
    folderSelect.append(option);
  }
  for (const folder of selected) {
    const option = document.createElement('option');
    option.value = folder.folderKey;
    if (folder.accountId) option.dataset.folderAccount = folder.accountId;
    option.textContent = `${folder.accountName} / ${formatFolderDisplayName(folder)}`;
    folderSelect.append(option);
  }
}

/** Account options may acquire a different DOM value when real folder keys change. */
export function restoreFilterOption(
  select: HTMLSelectElement,
  value: string,
  account?: string,
): void {
  const matching = Array.from(select.options).find((o) =>
    account !== undefined
      ? o.dataset.accountScope === account
      : !o.dataset.accountScope && o.value === value,
  );
  select.value = matching?.value ?? select.options[0]?.value ?? '';
}

export function selectedFolderKeys(select: HTMLSelectElement): string[] {
  if (!select.value) return [];
  const account = select.selectedOptions[0]?.dataset.accountScope;
  return account
    ? Array.from(select.options)
        .filter((option) => option.dataset.folderAccount === account)
        .map((option) => option.value)
    : [select.value];
}

/** メール文字列をHTMLとして解釈せず、検証済みの原文範囲だけをmarkで囲む。 */
export function renderHighlighted(
  element: HTMLElement,
  text: string,
  ranges: readonly HighlightRange[] = [],
): void {
  let cursor = 0;
  for (const range of ranges) {
    element.append(element.ownerDocument.createTextNode(text.slice(cursor, range.startUtf16)));
    const mark = element.ownerDocument.createElement('mark');
    mark.textContent = text.slice(range.startUtf16, range.endUtf16);
    element.append(mark);
    cursor = range.endUtf16;
  }
  element.append(element.ownerDocument.createTextNode(text.slice(cursor)));
}

/** 件名・抜粋・アドレスはHTMLとして解釈しない。指定ページの結果行を追加する。 */
export function renderResultRows(
  results: HTMLElement,
  hits: readonly SearchHit[],
  onOpen: (docId: string) => void,
  canActivate: (event: KeyboardEvent) => boolean,
  onRefine: (kind: RelatedAction, value: string) => void,
  terms: readonly SearchTerm[],
  mode: SearchMode,
  visited?: ReadonlySet<string>,
): void {
  const document = results.ownerDocument;
  const fragment = document.createDocumentFragment();
  const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
  for (const hit of hits) {
    const item = document.createElement('li');
    item.className = 'result-row';
    const member = results.classList.contains('thread-members');
    if (hit.threadMatchKind) item.dataset.threadMatch = hit.threadMatchKind;
    if (member && hit.threadDepth !== undefined) {
      item.dataset.threadDepth = String(hit.threadDepth);
      item.style.marginInlineStart = Math.min(hit.threadDepth, 5) * 1.1 + 'rem';
    }
    item.dataset.docId = hit.docId;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'result-open';
    const subject = document.createElement('span');
    subject.className = 'result-subject';
    renderHighlighted(subject, hit.subject || message('noSubject'), hit.subjectHighlights);
    subject.title = subject.textContent ?? '';
    const states = [
      [hit.isRead === false, message('searchStateUnread'), '●'],
      [hit.isFlagged === true, message('searchStateFlagged'), '★'],
      [hit.hasAttachments === true, message('attachmentYes'), message('searchAttachmentIcon')],
    ] as const;
    const stateLabels: string[] = [];
    const icons = document.createDocumentFragment();
    for (const [enabled, label, icon] of states) {
      if (!enabled) continue;
      const mark = document.createElement('span');
      mark.className = 'result-state';
      mark.setAttribute('aria-hidden', 'true');
      mark.title = label;
      mark.textContent = icon;
      icons.append(mark);
      stateLabels.push(label);
    }
    subject.prepend(icons);
    const sender = document.createElement('span');
    sender.className = 'result-sender';
    renderHighlighted(sender, hit.fromText || message('unknownSender'), hit.fromHighlights);
    sender.title = sender.textContent;
    const date = document.createElement(hit.sentAtMs === null ? 'span' : 'time');
    date.className = 'result-date';
    date.textContent =
      hit.sentAtMs === null ? message('unknownDate') : dateFormat.format(hit.sentAtMs);
    if (date instanceof HTMLTimeElement && hit.sentAtMs !== null)
      date.dateTime = new Date(hit.sentAtMs).toISOString();
    const people = document.createElement('span');
    people.className = 'result-people';
    people.append(sender);
    if (hit.toText) {
      const to = document.createElement('span');
      to.className = 'result-to';
      const [prefix, suffix] = message('searchResultTo', '\uFFFC').split('\uFFFC');
      to.append(prefix ?? '');
      renderHighlighted(to, hit.toText, hit.toHighlights);
      to.append(suffix ?? '');
      people.append(to);
    }
    const snippet = document.createElement('span');
    snippet.className = 'result-snippet';
    renderHighlighted(snippet, hit.snippet, hit.snippetHighlights);
    const folder = document.createElement('span');
    folder.className = 'result-folder';
    const path = hit.folderName.split(/\s*\/\s*/u).filter(Boolean);
    const leaf = path.pop();
    folder.textContent =
      leaf && path.length ? leaf + '（' + path.join(' / ') + '）' : hit.folderName;
    folder.dataset.folderLabel = message('resultFolderLabel');
    folder.setAttribute('aria-label', folder.dataset.folderLabel + hit.folderName);
    folder.title = hit.folderName;
    button.setAttribute(
      'aria-label',
      [
        ...(hit.threadMatchKind
          ? [
              message(
                hit.threadMatchKind === 'context'
                  ? 'threadContextMail'
                  : hit.threadMatchKind === 'indirect'
                    ? 'threadIndirectMatch'
                    : 'threadDirectMatch',
              ),
            ]
          : []),
        ...stateLabels,
        subject.title,
        message('searchResultFrom', sender.textContent),
        date.textContent,
        hit.folderName,
      ].join('、'),
    );
    button.append(subject, people, date, folder);
    if (hit.bodyRegion || hit.threadMatchKind === 'indirect') {
      const label = document.createElement('span');
      label.className = 'result-match';
      label.textContent = message(
        hit.bodyRegion === 'quote'
          ? 'quotedBodyMatch'
          : hit.bodyRegion === 'signature'
            ? 'signatureBodyMatch'
            : 'threadIndirectMatch',
      );
      button.append(label);
    }
    for (const [index, reason] of (hit.matchDetails ?? []).entries()) {
      const label = document.createElement('span');
      label.className = 'result-match';
      renderHighlighted(label, reason, hit.matchDetailHighlights?.[index]);
      button.append(label);
    }
    if (hit.snippet) {
      snippet.id = (member ? 'thread-snippet-' : 'snippet-') + hit.docId;
      button.setAttribute('aria-describedby', snippet.id);
      button.append(snippet);
    }
    button.addEventListener('click', (event) => {
      if (event.detail < 2) onOpen(hit.docId);
    });
    button.addEventListener('keydown', (event) => {
      if (!canActivate(event)) {
        if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const parent = results.classList.contains('thread-members') ? results.parentElement : null;
        if (event.key === 'ArrowLeft' && parent) {
          event.preventDefault();
          parent.querySelector<HTMLButtonElement>(':scope > .result-open')?.focus();
          return;
        }
        const badge = item.querySelector<HTMLButtonElement>(':scope > .thread-badge');
        if (
          badge &&
          (badge.getAttribute('aria-expanded') === 'false') === (event.key === 'ArrowRight')
        ) {
          event.preventDefault();
          badge.click();
        }
        return;
      }
      const list = results.closest('#results') ?? results;
      const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('.result-open')).filter(
        (candidate) => !candidate.closest('[hidden]'),
      );
      const currentIndex = buttons.indexOf(button);
      let nextIndex = currentIndex;
      switch (event.key) {
        case 'ArrowDown':
          nextIndex = Math.min(currentIndex + 1, buttons.length - 1);
          break;
        case 'ArrowUp':
          nextIndex = Math.max(0, currentIndex - 1);
          break;
        case 'Home':
          nextIndex = 0;
          break;
        case 'End':
          nextIndex = buttons.length - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      buttons[nextIndex]?.focus();
    });
    item.append(button);
    if (visited?.has(hit.docId)) markResultVisited(item);
    const related = relatedButton(document, hit, onRefine, terms, mode, member);
    const members = hit.threadMembers;
    if (members?.length) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'thread-badge';
      const label = members.length.toLocaleString('ja-JP');
      const title = hit.subject || message('noSubject');
      const context = members.some((entry) => entry.threadMatchKind === 'context');
      const collapsedLabel = context
        ? message('threadWithContext', [
            (members.length + 1).toLocaleString('ja-JP'),
            (
              hit.threadMatchCount ??
              members.filter((entry) => entry.threadMatchKind !== 'context').length + 1
            ).toLocaleString('ja-JP'),
          ])
        : message('searchThreadBadge', label);
      const expandedLabel = context
        ? title + '、' + collapsedLabel
        : message('searchThreadShow', [title, label]);
      toggle.textContent = collapsedLabel;
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-label', expandedLabel);
      const children = document.createElement('ul');
      children.className = 'thread-members';
      children.id = 'thread-' + hit.docId;
      children.hidden = true;
      toggle.setAttribute('aria-controls', children.id);
      toggle.addEventListener('click', () => {
        if (children.hidden && !children.childElementCount) {
          const ordered = [...members];
          if (hit.threadLeadIndex !== undefined && (context || hit.threadLeadIndex > 0)) {
            const lead = { ...hit };
            delete lead.threadMembers;
            ordered.splice(hit.threadLeadIndex, 0, lead);
          }
          renderResultRows(children, ordered, onOpen, canActivate, onRefine, terms, mode, visited);
        }
        children.hidden = !children.hidden;
        toggle.textContent = children.hidden ? collapsedLabel : message('searchThreadCollapse');
        toggle.setAttribute('aria-expanded', String(!children.hidden));
        toggle.setAttribute(
          'aria-label',
          children.hidden ? expandedLabel : message('searchThreadHide', title),
        );
      });
      if (related) item.append(related);
      item.append(toggle);
      item.append(children);
    } else if (related) item.append(related);
    fragment.append(item);
  }
  results.append(fragment);
}

export function markResultVisited(row: HTMLElement): void {
  if (row.classList.contains('result-visited')) return;
  const button = row.querySelector<HTMLButtonElement>('.result-open');
  if (!button) return;
  row.classList.add('result-visited');
  button.setAttribute(
    'aria-label',
    message('searchVisitedLabel', button.getAttribute('aria-label') ?? ''),
  );
  button.title = message('searchVisitedTitle');
}
