import type { Database } from '@sqlite.org/sqlite-wasm';

const columns = {
  documentCount: '1',
  ready: "body_state='ready'",
  pending: "body_state='pending'",
  failed: "body_state='failed'",
  encrypted: "body_state='encrypted'",
  unavailable: "body_state='unavailable'",
  recheckFailed: 'recheck_failed',
  checkedFiles: "coalesce(file_state IN ('partial','checked'),0)",
  partialFiles: "coalesce(file_state='partial',0)",
  pendingFiles: "coalesce(file_state='pending',0)",
};
const entries = Object.entries(columns);
const names = Object.keys(columns).join(',');
const indexes = {
  idx_docs_sent: 'sent_at_ms DESC,doc_no ASC',
  idx_docs_folder_sent: 'folder_key,sent_at_ms DESC',
  idx_docs_flagged: 'folder_key,sent_at_ms DESC,doc_no ASC',
  idx_docs_thread: 'thread_key,sent_at_ms DESC',
  idx_docs_fingerprint: 'folder_key,header_fingerprint',
};
// A conversation root can have a subject key even when its replies have a References key.
export const headerMessageIdSql =
  "trim(json_extract(header_text,'$.headerMessageId'),char(9,10,13,32,60,62))";

export function ensureIndexes(db: Database) {
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_payload_message_id ON document_payloads(${headerMessageIdSql})`,
  );
  for (const [name, fields] of Object.entries(indexes))
    db.exec(
      `CREATE INDEX IF NOT EXISTS ${name} ON documents(${fields})` +
        (name === 'idx_docs_flagged' ? ' WHERE is_flagged=1' : ''),
    );
}
export function dropIndexes(db: Database) {
  db.exec('DROP INDEX IF EXISTS idx_payload_message_id');
  for (const name of Object.keys(indexes)) db.exec('DROP INDEX IF EXISTS ' + name);
}
function delta(row: 'NEW' | 'OLD', direction: 1 | -1) {
  const values = entries.map(
    ([, expression]) =>
      `${direction}*(${expression.replace(/body_state|recheck_failed|file_state/gu, (col) => row + '.' + col)})`,
  );
  return `INSERT INTO folder_counts(folderKey,${names}) VALUES(${row}.folder_key,${values.join(',')})
    ON CONFLICT(folderKey) DO UPDATE SET ${entries.map(([n]) => n + '=' + n + '+excluded.' + n).join(',')};`;
}
export function ensureCountTriggers(db: Database) {
  const added = delta('NEW', 1),
    removed = delta('OLD', -1);
  const removeEmpty =
    'DELETE FROM folder_counts WHERE folderKey=OLD.folder_key AND documentCount=0;';
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS docs_insert AFTER INSERT ON documents BEGIN ${added} END;
    CREATE TRIGGER IF NOT EXISTS docs_delete AFTER DELETE ON documents BEGIN ${removed} ${removeEmpty} END;
    CREATE TRIGGER IF NOT EXISTS docs_update AFTER UPDATE OF folder_key,body_state,file_state,recheck_failed ON documents
    WHEN OLD.folder_key!=NEW.folder_key OR OLD.body_state!=NEW.body_state OR OLD.file_state IS NOT NEW.file_state OR OLD.recheck_failed!=NEW.recheck_failed
    BEGIN ${removed} ${removeEmpty} ${added} END;`);
}
export function rebuildCounts(db: Database) {
  db.exec(`DELETE FROM folder_counts;
  INSERT INTO folder_counts(folderKey,${names})
  SELECT folder_key,${entries.map(([, v]) => 'sum(' + v + ')').join(',')} FROM documents GROUP BY folder_key`);
}
export function dropCountTriggers(db: Database) {
  db.exec(
    'DROP TRIGGER IF EXISTS docs_insert; DROP TRIGGER IF EXISTS docs_update; DROP TRIGGER IF EXISTS docs_delete;',
  );
}
export function initializeSchema(db: Database) {
  const version = Number(db.selectValue('PRAGMA user_version'));
  if (version > 1) throw new Error('unsupported_sqlite_version');
  db.exec(
    'PRAGMA cache_size=-32000; PRAGMA temp_store=MEMORY; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON;',
  );
  db.transaction(() => {
    // Version zero was a mirror: the original IndexedDB is still complete.
    if (version === 0)
      db.exec(
        'DROP TABLE IF EXISTS grams; DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS folders;',
      );
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS folders(folder_key TEXT PRIMARY KEY,account_id TEXT,account_name TEXT NOT NULL,path TEXT,name TEXT NOT NULL,is_selected INTEGER NOT NULL,special_use TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS documents(doc_no INTEGER PRIMARY KEY,doc_id TEXT NOT NULL UNIQUE,folder_key TEXT NOT NULL,thread_key TEXT NOT NULL,header_fingerprint TEXT NOT NULL,sent_at_ms INTEGER,is_read INTEGER,is_flagged INTEGER,has_attachments INTEGER,body_state TEXT NOT NULL,file_state TEXT,recheck_failed INTEGER NOT NULL,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS document_payloads(doc_no INTEGER PRIMARY KEY,header_text TEXT NOT NULL,payload BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_grams(doc_no INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS folder_counts(folderKey TEXT PRIMARY KEY,${entries.map(([n]) => n + ' INTEGER NOT NULL').join(',')});
      CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(tokens,tokenize='ascii',detail=none,content='',contentless_delete=1);
      CREATE TABLE IF NOT EXISTS custom_aliases(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,target TEXT NOT NULL,alias_reading TEXT NOT NULL,UNIQUE(kind,target,alias_reading));
      INSERT INTO grams(grams,rank) VALUES('secure-delete',1);
      PRAGMA user_version=1;`);
    if (db.selectValue("SELECT value FROM meta WHERE key='bulk'") !== 1) {
      ensureIndexes(db);
      ensureCountTriggers(db);
      db.exec("INSERT INTO grams(grams,rank) VALUES('automerge',4)");
    }
  });
}
