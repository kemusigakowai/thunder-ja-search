import type { MimePart } from '../domain/models';
export interface ApiFolder {
  readonly id: string;
  readonly accountId: string;
  readonly path: string;
  readonly name: string;
  readonly specialUse?: readonly string[];
  readonly subFolders?: readonly ApiFolder[];
  readonly isVirtual?: boolean;
}
export interface ApiHeader {
  readonly id: number;
  readonly folder?: ApiFolder;
  readonly date?: Date;
  readonly author: string;
  readonly recipients: readonly string[];
  readonly ccList?: readonly string[];
  readonly bccList?: readonly string[];
  readonly subject: string;
  readonly headerMessageId?: string;
  readonly size?: number;
  readonly read: boolean;
  readonly flagged: boolean;
  readonly headersOnly?: boolean;
}
export interface ApiMessageList {
  readonly id: string | null;
  readonly messages: readonly ApiHeader[];
}
export interface ApiAccount {
  readonly identities?: readonly { readonly email: string }[];
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly rootFolder: ApiFolder;
}
export interface ApiContact {
  readonly id: string;
  readonly vCard: string;
  readonly remote?: boolean;
}
export interface ApiAddressBook {
  readonly id: string;
  readonly remote?: boolean;
}
export interface ExtensionSender {
  readonly tab?: { readonly windowId?: number };
  readonly id?: string;
  readonly url?: string;
}
export interface ExtensionEvent<
  T extends (...args: never[]) => unknown,
  Options extends unknown[] = unknown[],
> {
  addListener(listener: T, ...options: Options): void;
}
export interface ThunderbirdApi {
  readonly runtime: {
    readonly id: string;
    getContexts?(filter: {
      windowIds?: number[];
      documentUrls?: string[];
      frameIds: number[];
    }): Promise<readonly { tabId: number; windowId?: number; documentUrl?: string }[]>;
    getURL(path: string): string;
    getManifest(): { version: string };
    getBrowserInfo?(): Promise<{ name: string; version: string }>;
    getPlatformInfo?(): Promise<{ os: string }>;
    getBackgroundPage?(): Promise<{
      postMessage(message: unknown, origin: string, transfer: MessagePort[]): void;
    } | null>;
    sendMessage(message: unknown): Promise<unknown>;
    readonly onMessage: ExtensionEvent<
      (message: unknown, sender: ExtensionSender) => Promise<unknown>
    >;
    readonly onStartup: ExtensionEvent<() => void | Promise<void>>;
    readonly onInstalled: ExtensionEvent<
      (details: {
        readonly reason: string;
        readonly previousVersion?: string;
      }) => void | Promise<void>
    >;
  };
  readonly accounts: { list(includeSubFolders?: boolean): Promise<readonly ApiAccount[]> };
  readonly messages: {
    list(folderId: string): Promise<ApiMessageList>;
    query?(queryInfo: {
      folderId: string;
      headerMessageId?: string;
      fromDate?: Date;
      toDate?: Date;
      includeSubFolders: boolean;
    }): Promise<ApiMessageList>;
    continueList(listId: string): Promise<ApiMessageList>;
    abortList(listId: string): Promise<void>;
    get(messageId: number): Promise<ApiHeader>;
    getAttachmentFile?(messageId: number, partName: string): Promise<File>;
    getHeaders?(
      messageId: number,
      options?: { decodeHeaders: boolean },
    ): Promise<Readonly<Record<string, readonly string[]>>>;
    getFull(
      messageId: number,
      options: { decrypt: boolean; decodeContent: boolean; decodeHeaders: boolean },
    ): Promise<MimePart>;
    readonly onNewMailReceived: ExtensionEvent<
      (folder: ApiFolder, messages: ApiMessageList) => void | Promise<void>,
      [monitorAllFolders?: boolean]
    >;
    readonly onMoved: ExtensionEvent<
      (original: ApiMessageList, moved: ApiMessageList) => void | Promise<void>
    >;
    readonly onCopied: ExtensionEvent<
      (original: ApiMessageList, copied: ApiMessageList) => void | Promise<void>
    >;
    readonly onDeleted: ExtensionEvent<(messages: ApiMessageList) => void | Promise<void>>;
    readonly onUpdated: ExtensionEvent<
      (header: ApiHeader, properties: unknown) => void | Promise<void>
    >;
  };
  readonly folders: {
    readonly onFolderInfoChanged?: ExtensionEvent<
      (folder: ApiFolder, info: { readonly totalMessageCount?: number }) => void
    >;
    readonly onRenamed: ExtensionEvent<(original: ApiFolder, renamed: ApiFolder) => void>;
    readonly onMoved: ExtensionEvent<(original: ApiFolder, moved: ApiFolder) => void>;
    readonly onDeleted: ExtensionEvent<(folder: ApiFolder) => void>;
  };
  readonly windows?: {
    get?(id: number): Promise<{ type?: string }>;
    update?(id: number, changes: { focused: boolean }): Promise<unknown>;
    openDefaultBrowser?(url: string): Promise<void>;
  };
  readonly messengerUtilities: {
    parseMailboxString(text: string): Promise<readonly { name?: string; email?: string }[]>;
  };
  readonly messageDisplay: {
    getDisplayedMessages?(tabId: number): Promise<ApiMessageList>;
    open(options: { messageId: number; location: 'tab' }): Promise<unknown>;
  };
  readonly storage: {
    readonly local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(value: Record<string, unknown>): Promise<void>;
    };
  };
  readonly mailTabs: {
    get(tabId: number): Promise<{ readonly displayedFolder?: ApiFolder }>;
  };
  readonly commands: {
    readonly onCommand: ExtensionEvent<
      (
        command: string,
        tab?: { id: number; windowId?: number; type: string },
      ) => void | Promise<void>
    >;
  };
  readonly tabs: {
    create(options: { url: string; windowId?: number }): Promise<unknown>;
    query?(filter: {
      windowId?: number;
      currentWindow?: boolean;
      type?: string;
    }): Promise<readonly { id: number; windowId?: number; url?: string }[]>;
    reload?(tabId: number, options: { bypassCache: boolean }): Promise<void>;
    update?(tabId: number, props: { active: boolean; url?: string }): Promise<unknown>;
  };
  readonly action: {
    readonly onClicked: ExtensionEvent<(tab?: { windowId?: number }) => void | Promise<void>>;
  };
  readonly permissions: {
    contains(permissions: { permissions: string[] }): Promise<boolean>;
    request(permissions: { permissions: string[] }): Promise<boolean>;
    remove(permissions: { permissions: string[] }): Promise<boolean>;
    readonly onRemoved: ExtensionEvent<(permissions: { permissions?: readonly string[] }) => void>;
    readonly onAdded: ExtensionEvent<(permissions: { permissions?: readonly string[] }) => void>;
  };
  readonly addressBooks: {
    list(): Promise<readonly ApiAddressBook[]>;
    readonly contacts: {
      list(id: string): Promise<readonly ApiContact[]>;
      readonly onCreated: ExtensionEvent<() => void>;
      readonly onUpdated: ExtensionEvent<() => void>;
      readonly onDeleted: ExtensionEvent<() => void>;
    };
  };
  readonly alarms: {
    create(
      name: string,
      options: { periodInMinutes: number } | { delayInMinutes: number } | { when: number },
    ): void | Promise<void>;
    clear?(name: string): Promise<boolean>;
    readonly onAlarm: ExtensionEvent<(alarm: { name: string }) => void>;
  };
  readonly i18n: { getMessage(name: string, substitutions?: string | string[]): string };
}
declare global {
  const messenger: ThunderbirdApi;
}
