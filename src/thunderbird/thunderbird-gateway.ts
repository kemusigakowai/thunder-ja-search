import { subjectThreadKey } from '../search/threads';
import type { DocumentRecord, FolderRecord, MailboxValue } from '../domain/models';
import type { ApiFolder, ApiHeader } from './api-types';

export async function fingerprint(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** APIメールIDはこの実行中だけ使い、永続化しない。 */
export class ThunderbirdGateway {
  async folders(selected: ReadonlySet<string>): Promise<readonly FolderRecord[]> {
    const folders: FolderRecord[] = [];
    for (const account of await messenger.accounts.list(true)) {
      const visit = (folder: ApiFolder, parentNames: readonly string[]): void => {
        const isRoot = folder.path === '/';
        const namesForChildren =
          isRoot || folder.isVirtual ? parentNames : [...parentNames, folder.name];
        if (!folder.isVirtual && !isRoot)
          folders.push({
            folderKey: folder.id,
            accountId: account.id,
            accountName: account.name,
            name: namesForChildren.join(' / '),
            path: folder.path,
            specialUse: folder.specialUse ?? [],
            isSelected: selected.has(folder.id),
          });
        for (const child of folder.subFolders ?? []) visit(child, namesForChildren);
      };
      visit(account.rootFolder, []);
    }
    return folders;
  }

  async *headers(folderKey: string, signal?: AbortSignal): AsyncGenerator<readonly ApiHeader[]> {
    if (signal?.aborted) return;
    let listId: string | null = null;
    try {
      let page = await messenger.messages.list(folderKey);
      while (true) {
        listId = page.id;
        if (signal?.aborted) return;
        yield page.messages;
        if (!listId || signal?.aborted) return;
        page = await messenger.messages.continueList(listId);
      }
    } finally {
      if (listId) {
        try {
          await messenger.messages.abortList(listId);
        } catch {
          /* 既に完了した一覧もある。 */
        }
      }
    }
  }

  async headerFingerprint(header: ApiHeader): Promise<string> {
    return fingerprint(
      JSON.stringify([
        header.headerMessageId ?? null,
        header.date?.getTime() ?? null,
        header.size ?? null,
        header.subject,
        header.author,
        header.recipients,
        header.ccList ?? [],
        header.bccList ?? [],
      ]),
    );
  }

  private async mailboxes(
    headers: readonly string[],
    recipientKind?: MailboxValue['recipientKind'],
  ): Promise<readonly MailboxValue[]> {
    const result: MailboxValue[] = [];
    for (const headerText of headers) {
      const parsed = await messenger.messengerUtilities.parseMailboxString(headerText);
      if (!parsed.length)
        result.push({
          headerText,
          displayName: null,
          address: null,
          ...(recipientKind ? { recipientKind } : {}),
        });
      for (const mailbox of parsed)
        result.push({
          headerText,
          ...(recipientKind ? { recipientKind } : {}),
          displayName: mailbox.name || null,
          address: mailbox.email || null,
        });
    }
    return result;
  }

  async document(
    header: ApiHeader,
    folderKey: string,
    docId: string,
    docNo: number,
    version: number,
  ): Promise<DocumentRecord> {
    const [fromValues, direct, cc, bcc, headerFingerprint] = await Promise.all([
      this.mailboxes([header.author]),
      this.mailboxes(header.recipients, 'to'),
      this.mailboxes(header.ccList ?? [], 'cc'),
      this.mailboxes(header.bccList ?? [], 'bcc'),
      this.headerFingerprint(header),
    ]);
    const date = header.date?.getTime();
    return {
      docId,
      docNo,
      version,
      folderKey,
      headerMessageId: header.headerMessageId ?? null,
      sentAtMs: date !== undefined && Number.isFinite(date) ? date : null,
      subject: header.subject,
      threadKey: subjectThreadKey(header.subject, docId),
      fromValues,
      toValues: [...direct, ...cc, ...bcc],
      sizeBytes: header.size ?? null,
      isRead: header.read,
      isFlagged: header.flagged,
      hasAttachments: null,
      headerFingerprint,
    };
  }
}
