import { formatFolderDisplayName } from '../../domain/folder-display-name';
import { isContentLevel, type ContentLevel } from '../../domain/models';
import { message, requireElement } from '../shared/dom';
import type { FolderChoice } from '../shared/view-models';

function accountKey(folder: FolderChoice): string {
  return folder.accountId ?? folder.accountName;
}

function filterText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** 選択は一覧の表示・非表示から独立させ、更新時には利用者が変更した項目だけを引き継ぐ。 */
export class FolderPicker {
  private folders: readonly FolderChoice[] = [];
  private selected = new Set<string>();
  private rows: ((needle: string) => boolean)[] = [];
  private groups: (() => void)[] = [];
  private readonly level;
  savedLevel: ContentLevel = 'body';
  private readonly container;
  private readonly account;
  private readonly filter;
  private readonly review;
  private readonly inbox;
  private readonly standard;
  private readonly submit;
  private readonly count;
  private readonly removal;
  private readonly empty;

  constructor(
    private readonly doc: Document,
    signal: AbortSignal,
  ) {
    const button = (id: string) => requireElement(doc, id, HTMLButtonElement);
    this.container = requireElement(doc, 'folder-choices', HTMLElement);
    this.account = requireElement(doc, 'scope-account', HTMLSelectElement);
    this.filter = requireElement(doc, 'folder-filter', HTMLInputElement);
    this.review = requireElement(doc, 'only-selected', HTMLInputElement);
    this.inbox = button('add-inbox');
    this.standard = button('add-standard');
    this.level = requireElement(doc, 'content-level', HTMLSelectElement);
    this.level.addEventListener('change', () => this.draw(), { signal });
    this.submit = button('save-scope');
    this.count = requireElement(doc, 'scope-count', HTMLElement);
    this.removal = requireElement(doc, 'scope-removal', HTMLElement);
    this.empty = doc.createElement('p');
    this.empty.setAttribute('role', 'status');
    this.account.addEventListener('change', () => this.draw(), { signal });
    this.filter.addEventListener('input', () => this.draw(), { signal });
    this.filter.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
      },
      { signal },
    );
    this.review.addEventListener(
      'change',
      () => {
        if (this.review.checked) {
          this.filter.value = '';
          this.account.value = '';
        }
        this.draw();
      },
      { signal },
    );
    this.inbox.addEventListener('click', () => this.addRoles(['inbox']), { signal });
    this.standard.addEventListener('click', () => this.addRoles(['inbox', 'sent', 'archives']), {
      signal,
    });
  }
  get keys(): readonly string[] {
    return [...this.selected];
  }
  get savedKeys(): readonly string[] {
    return this.folders.filter((f) => f.isSelected).map((f) => f.folderKey);
  }
  setLevel(level: ContentLevel): void {
    this.savedLevel = level;
    this.level.value = level;
  }
  get contentLevel(): ContentLevel {
    return isContentLevel(this.level.value) ? this.level.value : this.savedLevel;
  }
  get changed(): boolean {
    if (this.contentLevel !== this.savedLevel && (this.keys.length || this.savedKeys.length))
      return true;
    return this.folders.some((f) => this.selected.has(f.folderKey) !== f.isSelected);
  }

  update(folders: readonly FolderChoice[], keepDraft = true): void {
    const overrides = new Map(
      this.folders
        .filter((f) => keepDraft && this.selected.has(f.folderKey) !== f.isSelected)
        .map((f) => [f.folderKey, this.selected.has(f.folderKey)]),
    );
    this.folders = folders;
    this.selected = new Set(
      folders.filter((f) => overrides.get(f.folderKey) ?? f.isSelected).map((f) => f.folderKey),
    );
    const account = this.account.value;
    const all = this.doc.createElement('option');
    all.value = '';
    all.textContent = message('allAccounts');
    this.account.replaceChildren(all);
    this.container.replaceChildren();
    this.rows = [];
    this.groups = [];
    const accounts = new Map<string, FolderChoice[]>();
    for (const folder of folders) {
      const key = accountKey(folder);
      const group = accounts.get(key) ?? [];
      group.push(folder);
      accounts.set(key, group);
    }
    for (const [key, group] of accounts) {
      const name = group[0]?.accountName ?? key;
      const option = this.doc.createElement('option');
      option.value = key;
      option.textContent = name;
      this.account.append(option);
      this.buildGroup(group, name);
    }
    if (accounts.has(account)) this.account.value = account;
    this.container.append(this.empty);
    this.draw();
  }
  commit(): void {
    this.savedLevel = this.contentLevel;
    this.folders = this.folders.map((f) => ({ ...f, isSelected: this.selected.has(f.folderKey) }));
    this.draw();
  }
  private inAccount(folder: FolderChoice): boolean {
    return !this.account.value || this.account.value === accountKey(folder);
  }
  private hasRole(folder: FolderChoice, roles: readonly string[]): boolean {
    return this.inAccount(folder) && roles.some((role) => folder.specialUse?.includes(role));
  }
  private addRoles(roles: readonly string[]): void {
    for (const folder of this.folders)
      if (this.hasRole(folder, roles)) this.selected.add(folder.folderKey);
    this.filter.value = '';
    this.draw();
  }
  private buildGroup(folders: readonly FolderChoice[], name: string): void {
    const group = this.doc.createElement('fieldset');
    group.className = 'folder-group';
    const legend = this.doc.createElement('legend');
    legend.textContent = name;
    group.append(legend);
    const descendants = new Map<string, string[]>();
    for (const folder of folders) {
      let path = folder.path ?? '';
      while (path.lastIndexOf('/') > 0) {
        path = path.slice(0, path.lastIndexOf('/'));
        const children = descendants.get(path) ?? [];
        children.push(folder.folderKey);
        descendants.set(path, children);
      }
    }
    const entries: HTMLElement[] = [];
    for (const folder of folders) {
      const row = this.doc.createElement('div');
      row.className = 'folder-entry';
      const depth = Math.max(0, (folder.path?.split('/').filter(Boolean).length ?? 1) - 1);
      row.style.paddingInlineStart = Math.min(depth, 4) * 0.8 + 'rem';
      const label = this.doc.createElement('label');
      label.className = 'folder-choice';
      const box = this.doc.createElement('input');
      box.type = 'checkbox';
      box.name = 'folder-key';
      box.value = folder.folderKey;
      const name = this.doc.createElement('span');
      const displayName = formatFolderDisplayName(folder);
      name.textContent = folder.name.trim()
        ? (displayName.split(' / ').at(-1) ?? displayName)
        : (displayName.split('/').at(-1) ?? displayName);
      label.append(box, name);
      row.append(label);
      box.addEventListener('change', () => {
        if (box.checked) this.selected.add(folder.folderKey);
        else this.selected.delete(folder.folderKey);
        this.draw();
        if (row.hidden) this.review.focus();
      });
      const children = descendants.get(folder.path ?? '') ?? [];
      const keys = [folder.folderKey, ...children];
      const subtree = this.doc.createElement('button');
      subtree.type = 'button';
      if (children.length) {
        row.append(subtree);
        subtree.addEventListener('click', () => {
          const remove = keys.every((key) => this.selected.has(key));
          for (const key of keys) {
            if (remove) this.selected.delete(key);
            else this.selected.add(key);
          }
          this.draw();
          if (row.hidden) this.review.focus();
        });
      }
      const selectChildren = children.length ? message('scopeSelectChildren') : '';
      const clearChildren = children.length ? message('scopeClearChildren') : '';
      const selectChildrenLabel = children.length
        ? message('scopeSelectChildrenLabel', folder.name)
        : '';
      const clearChildrenLabel = children.length
        ? message('scopeClearChildrenLabel', folder.name)
        : '';
      const searchName = filterText(displayName);
      this.rows.push((needle) => {
        box.checked = this.selected.has(folder.folderKey);
        row.hidden =
          !this.inAccount(folder) ||
          (this.review.checked && !box.checked) ||
          !searchName.includes(needle);
        if (children.length) {
          const selected = keys.every((key) => this.selected.has(key));
          subtree.textContent = selected ? clearChildren : selectChildren;
          subtree.setAttribute('aria-label', selected ? clearChildrenLabel : selectChildrenLabel);
        }
        return !row.hidden;
      });
      entries.push(row);
      group.append(row);
    }
    this.groups.push(() => {
      group.hidden = entries.every((row) => row.hidden);
    });
    this.container.append(group);
  }
  draw(busy = false): void {
    const needle = filterText(this.filter.value.trim());
    let visible = 0;
    for (const update of this.rows) if (update(needle)) visible++;
    for (const update of this.groups) update();
    this.empty.hidden = visible > 0;
    this.empty.textContent = !this.folders.length
      ? message('noFolders')
      : this.review.checked
        ? message('noSelectedFolders')
        : message('noMatchingFolders');
    const size = this.selected.size;
    this.count.textContent = message('scopeCount', size.toLocaleString('ja-JP'));
    const removed = this.folders.filter(
      (f) => f.isSelected && !this.selected.has(f.folderKey),
    ).length;
    this.removal.hidden = removed === 0;
    this.removal.textContent = removed
      ? message('scopeRemoveWarning', removed.toLocaleString('ja-JP'))
      : '';
    const warning = requireElement(this.doc, 'level-removal', HTMLElement);
    warning.textContent =
      this.savedKeys.length && this.savedLevel !== this.contentLevel
        ? this.contentLevel === 'headers'
          ? message('removeContentWarning')
          : this.savedLevel === 'files'
            ? message('removeFileContentWarning')
            : ''
        : '';
    warning.hidden = !warning.textContent;
    this.submit.textContent = this.changed
      ? size
        ? message('saveScope', size.toLocaleString('ja-JP'))
        : message('clearScope')
      : size
        ? message('scopeAlreadySaved')
        : message('chooseFolder');
    this.submit.disabled = busy || !this.changed;
    this.inbox.disabled = busy || !this.folders.some((f) => this.hasRole(f, ['inbox']));
    this.standard.disabled =
      busy || !this.folders.some((f) => this.hasRole(f, ['inbox', 'sent', 'archives']));
  }
}
