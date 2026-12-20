import { DatabaseSync } from 'node:sqlite';

// Recheck the deletion contract before supporting a new Pi Durable schema.
const supportedSchemaVersion = 3;

export function deletePiHistory(path: string, conversationIds: readonly number[]): void {
  if (!conversationIds.length) return;
  const db = new DatabaseSync(path);
  const ids = JSON.stringify(conversationIds);
  const selected = 'SELECT value FROM json_each(?)';
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; BEGIN IMMEDIATE');
    try {
      const schema = db.prepare('SELECT version FROM durable_schema WHERE singleton = 1').get();
      if (schema?.version !== supportedSchemaVersion) throw new Error('Unsupported Pi Durable schema for history deletion.');
      if (db.prepare(`SELECT 1 FROM tasks WHERE conversation_id IN (${selected}) AND status != 'terminal' LIMIT 1`).get(ids)) {
        throw new Error('Cannot delete Pi history while its tasks are active.');
      }
      const documents = `SELECT id FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN (${selected}))
        OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM tasks WHERE conversation_id IN (${selected})))`;
      db.prepare(`DELETE FROM document_revisions WHERE document_id IN (${documents})`).run(ids, ids);
      db.prepare(`DELETE FROM record_ids WHERE id IN (${documents})`).run(ids, ids);
      db.prepare(`DELETE FROM documents WHERE id IN (${documents})`).run(ids, ids);
      for (const table of ['entries', 'tasks', 'submissions']) {
        db.prepare(`DELETE FROM record_ids WHERE id IN (SELECT id FROM ${table} WHERE conversation_id IN (${selected}))`).run(ids);
        db.prepare(`DELETE FROM ${table} WHERE conversation_id IN (${selected})`).run(ids);
      }
      db.prepare(`DELETE FROM record_ids WHERE id IN (${selected})`).run(ids);
      db.prepare(`DELETE FROM conversations WHERE id IN (${selected})`).run(ids);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
