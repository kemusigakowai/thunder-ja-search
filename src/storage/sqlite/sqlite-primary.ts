import {
  INITIAL_META,
  type IndexMeta,
  type StoredDocument,
  type IndexJob,
  type FolderRecord,
  type ContentLevel,
} from '../../domain/models';
import { limitStoredContent } from '../content-level';
import { cleanAlias, type CustomAlias } from '../../search/custom-alias';
import {
  decodeDocument,
  decodeContent,
  documentSyncState,
  decodeJob,
  decodeFolder,
  decodeMeta,
} from '../record-decoders';
import { READING_DICTIONARY_VERSION } from '../../search/readings';
import { mergeHeaderReadings } from '../header-reading-index';
import type { SqliteIndex } from './sqlite-index';
import type { HeaderWrite, BodyWrite } from '../legacy-idb/document-writer';
import type { PrimaryCommand } from './sqlite-primary-command';

export class SqlitePrimary {
  constructor(readonly index: SqliteIndex) {
    index.database
      .exec(`CREATE TABLE IF NOT EXISTS primary_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS primary_jobs(id TEXT PRIMARY KEY,doc_id TEXT NOT NULL,value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS primary_jobs_doc ON primary_jobs(doc_id);`);
  }
  get ready() {
    return this.index.meta('primary') === 1;
  }
  private getState<T>(key: string, def: T): T {
    const value = this.index.database.selectValue('SELECT value FROM primary_state WHERE key=?', [
      key,
    ]);
    return typeof value === 'string' ? (JSON.parse(value) as T) : def;
  }
  private setState(key: string, value: unknown) {
    this.index.database.exec({
      sql: 'INSERT OR REPLACE INTO primary_state VALUES(?,?)',
      bind: [key, JSON.stringify(value)],
    });
  }
  readMeta() {
    return this.getState<IndexMeta>('index', INITIAL_META);
  }
  readJobs(): IndexJob[] {
    return this.index.database
      .selectValues('SELECT value FROM primary_jobs ORDER BY id')
      .map((v) => decodeJob(JSON.parse(String(v))));
  }
  readScope(): FolderRecord[] {
    return this.getState('scope', []);
  }
  readAliases(): CustomAlias[] {
    return this.getState('aliases', []);
  }
  private writeScope(folders: readonly FolderRecord[]) {
    this.index.folders(folders);
    this.setState('scope', folders);
  }
  private writeAliases(aliases: readonly CustomAlias[]) {
    this.index.aliases(aliases);
    this.setState('aliases', aliases);
  }
  private writeMeta(meta: IndexMeta) {
    this.setState('index', meta);
    this.index.setMeta('revision', meta.revision);
    this.index.setMeta('epoch', meta.generation);
    this.index.setMeta('seq', meta.revision);
  }
  /** Runs in the same SQLite transaction as the header and cursor updates. */
  advanceReadingRevision() {
    const meta = this.readMeta();
    this.writeMeta({ ...meta, revision: meta.revision + 1 });
  }
  initialize(meta: IndexMeta, folders: FolderRecord[], jobs: IndexJob[], aliases: CustomAlias[]) {
    this.index.database.transaction(() => {
      this.writeMeta({
        ...decodeMeta(meta),
        indexStrategy: 'text',
        postingsComplete: false,
        postingsBuild: null,
        postingsBuildCursor: null,
      });
      this.writeScope(folders);
      this.writeAliases(aliases);
      this.index.database.exec('DELETE FROM primary_jobs');
      for (const job of jobs) this.putJob(job);
      this.index.setMeta('cursor', -1);
      this.index.setMeta('primary', 1);
    });
  }
  private putJob(job: IndexJob) {
    decodeJob(job);
    this.index.database.exec({
      sql: 'INSERT OR REPLACE INTO primary_jobs(id,doc_id,value) VALUES(?,?,?)',
      bind: [job.jobId, job.docId, JSON.stringify(job)],
    });
  }
  private getJob(id: string): IndexJob | undefined {
    const raw = this.index.database.selectValue('SELECT value FROM primary_jobs WHERE id=?', [id]);
    return typeof raw === 'string' ? decodeJob(JSON.parse(raw)) : undefined;
  }
  private deleteJob(id: string) {
    this.index.database.exec({ sql: 'DELETE FROM primary_jobs WHERE id=?', bind: [id] });
  }
  private docVersion(id: string) {
    return this.index.database.selectValue('SELECT version FROM documents WHERE doc_id=?', [id]);
  }
  private batch(meta: IndexMeta, rows: readonly (HeaderWrite | BodyWrite)[], now: number) {
    const ids = rows.map(({ item }) => item.document.docId);
    if (new Set(ids).size !== ids.length) throw Error('invalid_document');
    const oldRows = new Map(this.index.rowsByDocIds(ids).map((row) => [row.document.docId, row]));
    const changes: { id: number; row: StoredDocument }[] = [];
    const saved: string[] = [];
    let firstStale = Infinity;
    let orderChanged = false,
      next = meta.nextDocNo;
    const selected = new Set(
      this.readScope()
        .filter((f) => f.isSelected)
        .map((f) => f.folderKey),
    );
    for (const row of rows) {
      let { document, content } = row.item;
      decodeDocument(document);
      decodeContent(content);
      if (document.docNo !== content.docNo) throw Error('invalid_document');
      if (content.generation !== meta.generation) continue;
      const old = oldRows.get(document.docId);
      const job = 'job' in row ? row.job : undefined;
      const expected = 'job' in row ? row.job.expectedVersion : row.expectedVersion;
      if (old?.document.version !== expected) continue;
      if (old && (old.document.docNo !== document.docNo || old.document.version > document.version))
        throw Error('invalid_document');
      if (job) {
        if (
          meta.isPaused ||
          job.docId !== document.docId ||
          job.scopeRevision !== meta.scopeRevision ||
          job.generation !== meta.generation ||
          !selected.has(document.folderKey)
        )
          continue;
        const claimed = job.ephemeral ? undefined : this.getJob(job.jobId);
        if (
          !job.ephemeral &&
          (!claimed ||
            claimed.state !== 'running' ||
            !job.claimToken ||
            job.claimToken !== claimed.claimToken ||
            claimed.expectedVersion !== expected ||
            claimed.scopeRevision !== meta.scopeRevision ||
            claimed.generation !== meta.generation ||
            (claimed.leaseExpiresAtMs ?? 0) <= now)
        )
          continue;
      }
      const fetched = content.bodyState;
      if (
        old?.content.bodyState.kind === 'ready' &&
        old.document.headerFingerprint === document.headerFingerprint &&
        (fetched.kind === 'failed' || fetched.kind === 'unavailable')
      ) {
        content = { ...old.content, verificationState: fetched };
        document = { ...document, hasAttachments: old.document.hasAttachments };
      }
      ({ document, content } = limitStoredContent({ document, content }, meta.contentLevel));
      document = {
        ...mergeHeaderReadings(document, old?.document),
        syncState: documentSyncState(content),
      };
      if (document.headerReadingVersion !== READING_DICTIONARY_VERSION)
        firstStale = Math.min(firstStale, document.docNo);
      changes.push({ id: document.docNo, row: { document, content } });
      orderChanged ||= !old || old.document.sentAtMs !== document.sentAtMs;
      next = Math.max(next, document.docNo + 1);
      saved.push(document.docId);
      if (job) {
        if (fetched.kind === 'failed' || fetched.kind === 'unavailable') {
          const persistent = { ...job };
          delete persistent.ephemeral;
          this.putJob({
            ...persistent,
            state: fetched.kind === 'failed' && job.attempts >= 5 ? 'failed' : 'retry_wait',
            claimToken: null,
            leaseExpiresAtMs: null,
            nextRunAtMs:
              now + Math.min(3600000, 300000 * 2 ** Math.min(10, Math.max(0, job.attempts - 1))),
          });
        } else if (!job.ephemeral) this.deleteJob(job.jobId);
      }
    }
    if (changes.length) {
      if (Number.isFinite(firstStale)) {
        const cursor = this.index.meta('readingCursor');
        if (cursor < 0 || cursor >= firstStale) this.index.setMeta('readingCursor', firstStale - 1);
      }
      this.index.apply(changes, undefined, meta.isRunning && meta.contentLevel !== 'headers');
      this.writeMeta({
        ...meta,
        nextDocNo: next,
        revision: meta.revision + 1,
        orderRevision: (meta.orderRevision ?? 0) + Number(orderChanged),
      });
    }
    return saved;
  }
  private adjustLevel(level: ContentLevel) {
    if (level === 'headers') this.index.database.exec('DELETE FROM primary_jobs');
    let after = 0;
    for (;;) {
      const ids = this.index.database
        .selectValues('SELECT doc_no FROM documents WHERE doc_no>? ORDER BY doc_no LIMIT 32', [
          after,
        ])
        .map(Number);
      if (!ids.length) return;
      const changes = this.index.rows(ids).flatMap((row) => {
        const limited = limitStoredContent(row, level);
        return limited === row ? [] : [{ id: row.document.docNo, row: limited }];
      });
      if (changes.length) this.index.apply(changes);
      after = ids.at(-1) ?? after;
    }
  }

  private run(command: PrimaryCommand): unknown {
    const meta = this.readMeta();
    switch (command.type) {
      case 'headers':
        return command.scope === undefined || meta.scopeRevision === command.scope
          ? this.batch(meta, command.rows, Date.now())
          : [];
      case 'bodies':
        return this.batch(meta, command.rows, command.now);
      case 'flags': {
        const doc = command.document,
          old = this.index.headersByDocIds([doc.docId])[0];
        if (
          !old ||
          old.version !== command.version ||
          meta.scopeRevision !== command.scope ||
          old.docNo !== doc.docNo ||
          old.folderKey !== doc.folderKey ||
          old.headerFingerprint !== doc.headerFingerprint ||
          doc.version !== command.version + 1
        )
          return false;
        this.index.updateFlags({
          ...old,
          ...(doc.references !== undefined && doc.inReplyTo !== undefined && doc.threadKey
            ? { references: doc.references, inReplyTo: doc.inReplyTo, threadKey: doc.threadKey }
            : {}),
          version: doc.version,
          isRead: doc.isRead,
          isFlagged: doc.isFlagged,
        });
        this.writeMeta({ ...meta, revision: meta.revision + 1 });
        return true;
      }
      case 'remove': {
        if (command.scope !== undefined && meta.scopeRevision !== command.scope) return true;
        const list = JSON.stringify(command.ids),
          db = this.index.database;
        const ids = db.selectValues(
          'SELECT doc_no FROM documents WHERE doc_id IN (SELECT value FROM json_each(?))',
          [list],
        );
        this.index.apply(ids.map((id) => ({ id: Number(id) })));
        db.exec({
          sql: 'DELETE FROM primary_jobs WHERE doc_id IN (SELECT value FROM json_each(?))',
          bind: [list],
        });
        this.writeMeta({
          ...meta,
          revision: meta.revision + 1,
          orderRevision: (meta.orderRevision ?? 0) + 1,
        });
        return true;
      }
      case 'scope': {
        const previous = meta.contentLevel ?? 'files';
        if (
          command.level &&
          command.level !== previous &&
          (command.level === 'headers' || previous === 'files')
        )
          this.adjustLevel(command.level);
        this.writeScope(command.folders.map(decodeFolder));
        this.writeMeta({
          ...meta,
          ...(command.level ? { contentLevel: command.level } : {}),
          scopeRevision: meta.scopeRevision + 1,
          revision: meta.revision + 1,
        });
        return meta.scopeRevision + 1;
      }
      case 'labels': {
        const incoming = new Map(command.folders.map((f) => [f.folderKey, f]));
        let changed = false;
        const rows = this.readScope().map((old) => {
          const f = incoming.get(old.folderKey);
          if (!f || (old.name === f.name && old.accountName === f.accountName)) return old;
          changed = true;
          return { ...old, name: f.name, accountName: f.accountName };
        });
        if (changed) {
          this.writeScope(rows);
          this.writeMeta({ ...meta, revision: meta.revision + 1 });
        }
        return true;
      }
      case 'meta':
        this.writeMeta({ ...meta, ...command.patch });
        return true;
      case 'contactsChanged':
        this.writeMeta({
          ...meta,
          revision: meta.revision + 1,
          contactsRevision: (meta.contactsRevision ?? 0) + 1,
        });
        return true;
      case 'alias': {
        const a = cleanAlias(command.alias.kind, command.alias.target, command.alias.reading);
        const rows = this.readAliases();
        const matches = (v: CustomAlias) =>
          v.kind === a.kind && v.target === a.target && v.reading === a.reading;
        if (rows.some(matches) === command.remove) {
          this.writeAliases(command.remove ? rows.filter((v) => !matches(v)) : [...rows, a]);
          this.writeMeta({
            ...meta,
            revision: meta.revision + 1,
            aliasesRevision: (meta.aliasesRevision ?? 0) + 1,
          });
        }
        return true;
      }
      case 'claim':
      case 'renew': {
        const { job, now, lease } = command;
        if (!Number.isSafeInteger(lease) || lease < 1 || !Number.isSafeInteger(now) || now < 0)
          throw Error('invalid_job_lease');
        const current = this.getJob(job.jobId);
        if (
          this.docVersion(job.docId) !== job.expectedVersion ||
          meta.isPaused ||
          meta.scopeRevision !== job.scopeRevision ||
          (job.generation !== undefined && job.generation !== meta.generation)
        )
          return false;
        if (command.type === 'renew') {
          if (
            !job.claimToken ||
            current?.state !== 'running' ||
            job.claimToken !== current.claimToken ||
            (current.leaseExpiresAtMs ?? 0) <= now ||
            current.generation !== meta.generation
          )
            return false;
          this.putJob({ ...current, leaseExpiresAtMs: now + lease });
          return true;
        }
        const folder = this.index.database.selectValue(
          'SELECT folder_key FROM documents WHERE doc_id=?',
          [job.docId],
        );
        if (!this.readScope().some((f) => f.folderKey === folder && f.isSelected)) return false;
        if (
          current &&
          ((current.state === 'running' && (current.leaseExpiresAtMs ?? 0) > now) ||
            (['queued', 'retry_wait'].includes(current.state) && current.nextRunAtMs > now) ||
            current.state === 'failed')
        )
          return false;
        const claim: IndexJob = {
          ...job,
          folderKey: String(folder),
          generation: meta.generation,
          state: 'running',
          claimToken: crypto.randomUUID(),
          leaseExpiresAtMs: now + lease,
          attempts: Math.min(Number.MAX_SAFE_INTEGER, (current?.attempts ?? 0) + 1),
          nextRunAtMs: now,
        };
        this.putJob(claim);
        return claim;
      }
      case 'release': {
        const { job, now } = command,
          current = this.getJob(job.jobId);
        if (current?.state === 'running' && job.claimToken && current.claimToken === job.claimToken)
          this.putJob({
            ...current,
            state: 'queued',
            claimToken: null,
            leaseExpiresAtMs: null,
            attempts: Math.max(0, current.attempts - 1),
            nextRunAtMs: now,
          });
        return true;
      }
      case 'resetRetries':
        for (const job of this.readJobs())
          if (job.state !== 'running')
            this.putJob({
              ...job,
              state: 'queued',
              attempts: 0,
              claimToken: null,
              leaseExpiresAtMs: null,
              nextRunAtMs: command.now,
            });
        return true;
      case 'putJob':
        this.putJob(command.job);
        return true;
      case 'deleteJob':
        this.deleteJob(command.id);
        return true;
      case 'clear': {
        this.index.reset(meta.generation + 1);
        this.index.database.exec('DELETE FROM primary_jobs');
        this.writeMeta({
          ...INITIAL_META,
          contactsRevision: meta.contactsRevision ?? 0,
          aliasesRevision: meta.aliasesRevision ?? 0,
          ...(meta.contentLevel ? { contentLevel: meta.contentLevel } : {}),
          generation: meta.generation + 1,
          revision: meta.revision + 1,
          scopeRevision: meta.scopeRevision + 1,
          isPaused: meta.isPaused,
        });
        this.index.setMeta('cursor', -1);
        this.index.setMeta('primary', 1);
        return true;
      }
      case 'rebuild':
        this.index.setMeta('rebuildCursor', 0);
        this.writeMeta({ ...meta, revision: meta.revision + 1 });
        return true;
    }
  }
  mutate(command: PrimaryCommand): unknown {
    return this.index.database.transaction(() => this.run(command));
  }
}
