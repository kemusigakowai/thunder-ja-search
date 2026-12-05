import type {
  ContentLevel,
  DocumentRecord,
  FolderChoice,
  IndexJob,
  IndexMeta,
} from '../../domain/models';
import type { CustomAlias } from '../../search/custom-alias';
import type { HeaderWrite, BodyWrite } from '../legacy-idb/document-writer';

export type PrimaryPatch = Partial<
  Pick<
    IndexMeta,
    | 'isPaused'
    | 'isRunning'
    | 'discoveredCount'
    | 'lastCheckedAtMs'
    | 'pauseReason'
    | 'consecutiveErrors'
    | 'nextRetryAtMs'
    | 'failedFolders'
    | 'lastErrorCode'
    | 'indexPhase'
    | 'revalidationFolderCursor'
  >
>;
export type PrimaryCommand =
  | { type: 'headers'; rows: readonly HeaderWrite[]; scope?: number }
  | { type: 'bodies'; rows: readonly BodyWrite[]; now: number }
  | { type: 'flags'; document: DocumentRecord; version: number; scope: number }
  | { type: 'remove'; ids: readonly string[]; scope?: number }
  | { type: 'scope'; folders: readonly FolderChoice[]; level?: ContentLevel }
  | { type: 'labels'; folders: readonly FolderChoice[] }
  | { type: 'meta'; patch: PrimaryPatch }
  | { type: 'claim' | 'renew'; job: IndexJob; lease: number; now: number }
  | { type: 'release'; job: IndexJob; now: number }
  | { type: 'resetRetries'; now: number }
  | { type: 'putJob'; job: IndexJob }
  | { type: 'deleteJob'; id: string }
  | { type: 'alias'; alias: CustomAlias; remove: boolean }
  | { type: 'contactsChanged' | 'clear' | 'rebuild' };
