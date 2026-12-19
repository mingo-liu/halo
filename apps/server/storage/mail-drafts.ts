import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { mailContent, mailDraft } from '../../../packages/contracts/mail.ts';
import type { MailContent } from '../../../packages/contracts/mail.ts';
import { HttpError, required } from '../errors.ts';

const active = "('pending', 'queued', 'sending')";
const lifetime = 86_400_000;
const row = mailDraft.extend({
  to: z.string().transform((value) => mailContent.shape.to.parse(JSON.parse(value))),
  account: z.string(), grant: z.uuid().nullable(),
});
const fields = 'SELECT m.*, r.threadId FROM mail_drafts m JOIN runs r ON r.id = m.runId';
export type MailSender = { from: string; account: string; grant: string | null };
export type StoredMail = z.infer<typeof row>;

export class MailDrafts {
  readonly #db: DatabaseSync;

  readonly #tx: <T>(change: () => T) => T;

  constructor(db: DatabaseSync, transaction: <T>(change: () => T) => T) {
    this.#db = db;
    this.#tx = transaction;
  }

  static install(db: DatabaseSync): void {
    db.exec(`CREATE TABLE IF NOT EXISTS mail_drafts (
      id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, "to" TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
      "from" TEXT NOT NULL, account TEXT NOT NULL, grant TEXT, version INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'pending', updatedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
      approvedAt INTEGER, messageId TEXT, gmailThreadId TEXT, error TEXT, UNIQUE(runId, revision)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mail_dispatch ON mail_drafts(state, approvedAt);`);
  }

  get(id: string): StoredMail | undefined {
    const value = this.#db.prepare(`${fields} WHERE m.id = ?`).get(id);
    return value && row.parse(value);
  }

  list() {
    this.expire();
    return this.#db.prepare(`${fields}
      WHERE m.state IN ${active} OR m.rowid IN (
        SELECT rowid FROM mail_drafts WHERE state NOT IN ${active} ORDER BY updatedAt DESC, rowid DESC LIMIT 100
      ) ORDER BY m.state IN ${active} DESC, m.updatedAt DESC, m.rowid DESC`)
      .all().map((value) => mailDraft.parse(row.parse(value)));
  }

  *exportRecords() {
    for (const value of this.#db.prepare(`${fields} ORDER BY m.rowid`).iterate()) {
      yield { kind: 'mailDraft', value: mailDraft.parse(row.parse(value)) };
    }
  }

  create(runId: string, revision: number, sender: MailSender, content: MailContent, now = Date.now()) {
    this.#db.prepare(`INSERT INTO mail_drafts (id, runId, revision, "to", subject, body, "from", account, grant, updatedAt, expiresAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(runId, revision) DO NOTHING`)
      .run(randomUUID(), runId, revision, JSON.stringify(content.to), content.subject, content.body, sender.from, sender.account, sender.grant, now, now + lifetime);
    return row.parse(this.#db.prepare(`${fields} WHERE m.runId = ? AND m.revision = ?`).get(runId, revision));
  }

  expire(now = Date.now()) {
    this.#db.prepare("UPDATE mail_drafts SET state = 'expired', updatedAt = ? WHERE state IN ('pending', 'queued') AND expiresAt <= ?").run(now, now);
  }

  edit(id: string, version: number, content: MailContent, sender: MailSender, now = Date.now()) {
    const result = this.#db.prepare(`UPDATE mail_drafts SET "to" = ?, subject = ?, body = ?, "from" = ?, account = ?, grant = ?,
      version = version + 1, updatedAt = ?, expiresAt = ?
      WHERE id = ? AND version = ? AND state = 'pending' AND expiresAt > ?`)
      .run(JSON.stringify(content.to), content.subject, content.body, sender.from, sender.account, sender.grant, now, now + lifetime, id, version, now);
    if (!result.changes) throw new HttpError(409, '邮件草稿已更改或不可编辑，请刷新。');
    return required(this.get(id));
  }

  decide(id: string, version: number, decision: 'approve' | 'reject', grant: string | null = null, now = Date.now()) {
    const decided = this.#tx(() => {
      this.expire(now);
      const draft = required(this.get(id));
      if (draft.version !== version) throw new HttpError(409, '邮件草稿已更改，请重新审阅。');
      if (decision === 'approve' && draft.approvedAt !== null && draft.state !== 'rejected') return draft;
      if (decision === 'reject' && draft.state === 'rejected') return draft;
      const result = decision === 'approve'
        ? this.#db.prepare("UPDATE mail_drafts SET state = 'queued', grant = COALESCE(grant, ?), approvedAt = ?, updatedAt = ? WHERE id = ? AND version = ? AND state = 'pending'").run(grant, now, now, id, version)
        : this.#db.prepare("UPDATE mail_drafts SET state = 'rejected', updatedAt = ? WHERE id = ? AND version = ? AND state IN ('pending', 'queued')").run(now, id, version);
      if (!result.changes) return null;
      return required(this.get(id));
    });
    if (!decided) throw new HttpError(409, '此邮件审批已处理或已失效。');
    return decided;
  }

  next() {
    const value = this.#db.prepare(`${fields} WHERE m.state = 'queued' ORDER BY m.approvedAt, m.rowid LIMIT 1`).get();
    return value && row.parse(value);
  }

  claim(draft: StoredMail, now = Date.now()) {
    return this.#db.prepare(`UPDATE mail_drafts SET state = 'sending', updatedAt = ?
      WHERE id = ? AND version = ? AND state = 'queued' AND approvedAt IS NOT NULL AND expiresAt > ?`)
      .run(now, draft.id, draft.version, now).changes === 1;
  }

  staleGrant() {
    this.#db.prepare("UPDATE mail_drafts SET state = 'stale', updatedAt = ? WHERE grant IS NOT NULL AND state IN ('pending', 'queued')").run(Date.now());
  }

  cancelRun(runId: string) {
    this.#db.prepare("UPDATE mail_drafts SET state = 'stale', updatedAt = ? WHERE runId = ? AND state IN ('pending', 'queued')").run(Date.now(), runId);
  }

  sendingInThread(threadId: string) {
    return Boolean(this.#db.prepare(`${fields} WHERE r.threadId = ? AND m.state IN ('queued', 'sending') LIMIT 1`).get(threadId));
  }

  deleteForThread(threadId: string) {
    this.#db.prepare('DELETE FROM mail_drafts WHERE runId IN (SELECT id FROM runs WHERE threadId = ?)').run(threadId);
  }

  failBeforeSend(draft: StoredMail, state: 'stale' | 'failed', reason: string) {
    this.#db.prepare("UPDATE mail_drafts SET state = ?, error = ?, updatedAt = ? WHERE id = ? AND version = ? AND state = 'queued'")
      .run(state, reason, Date.now(), draft.id, draft.version);
  }

  settle(draft: StoredMail, result: { state: 'submitted'; id: string; threadId: string } | { state: 'failed' | 'unknown'; error: string }) {
    const submitted = result.state === 'submitted';
    this.#db.prepare(`UPDATE mail_drafts SET state = ?, messageId = ?, gmailThreadId = ?, error = ?, updatedAt = ?
      WHERE id = ? AND version = ? AND state = 'sending'`)
      .run(result.state, submitted ? result.id : null, submitted ? result.threadId : null, submitted ? null : result.error, Date.now(), draft.id, draft.version);
  }

  recover() {
    this.#db.prepare("UPDATE mail_drafts SET state = 'unknown', updatedAt = ? WHERE state = 'sending'").run(Date.now());
  }

  // Older backups may predate mail drafts.
  static quarantineBackup(db: DatabaseSync, now = Date.now()): void {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_drafts'").get();
    if (!hasTable) return;
    db.prepare(`UPDATE mail_drafts SET state = CASE state WHEN 'pending' THEN 'stale' ELSE 'unknown' END,
      updatedAt = ? WHERE state IN ('pending', 'queued', 'sending')`).run(now);
  }
}
