import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import {
  accessRequest, approval, artifact, attachment, inboxItem, isTerminal, note, permissions, preferences, run, schedule, source, thread,
} from '../../../packages/contracts/index.ts';
import type { Artifact, Preferences, Run, RunStatus, Schedule, ScheduleInput, Source, ThreadUpdate } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Permissions } from '../../../packages/contracts/index.ts';
import { HttpError, required } from '../errors.ts';
import { nextOccurrence } from '../schedules.ts';
import type { ParsedFile } from '../attachments/attachments.ts';
import { documentContent } from '../attachments/attachments.ts';
import { dataSummary, memoryArchive, memoryImportResult } from '../../../packages/contracts/data.ts';

const active = "('queued', 'running', 'waiting_approval')";
const sqlBoolean = z.union([z.literal(0), z.literal(1)]).transform(Boolean);
const sqliteId = z.number().int().positive().nullable();
const threadRow = thread.extend({ piId: sqliteId, pinned: sqlBoolean, archived: sqlBoolean });
const runRow = run.extend({
  cancelRequested: sqlBoolean, submissionId: sqliteId, startedAt: z.number().nullable(), requestKey: z.string(),
  scheduleId: z.string().nullable(), firstEntry: sqliteId, lastEntry: sqliteId,
});
const inputRow = z.object({
  id: z.number().int().positive(), runId: z.uuid(), requestKey: z.string(), prompt: z.string(),
  createdAt: z.number(), afterEntry: z.number(), submissionId: sqliteId, entryId: sqliteId,
});
const attemptRow = z.object({
  id: z.number().int().positive(), runId: z.uuid(), revision: z.number().int().positive(),
  phase: z.enum(['preparing', 'running', 'superseding', 'superseded', 'succeeded', 'failed', 'cancelled']),
  afterEntry: z.number(), lastEntry: sqliteId, submissionId: sqliteId, createdAt: z.number(),
});
const approvalRow = approval.extend({ taskId: z.number(), digest: z.string(), signalPending: sqlBoolean });
const scheduleRow = schedule.omit({ period: true }).extend({
  enabled: sqlBoolean, cadence: z.enum(['daily', 'weekly']), weekday: z.number().nullable(),
});
const inboxRow = inboxItem.extend({ read: sqlBoolean });
const jsonSources = z.string().transform((value) => source.array().parse(JSON.parse(value)));
const artifactRow = artifact.extend({ sources: jsonSources });
const fileRow = attachment.extend({
  runId: z.uuid(), threadId: z.uuid(), data: z.instanceof(Uint8Array).transform((value) => Buffer.from(value)), text: z.string(), digest: z.string(),
  pdfScanPages: z.string().transform((value) => documentContent.shape.pdfScanPages.parse(JSON.parse(value))),
});
const receipt = z.object({ result: z.string() });
const githubRow = z.object({ login: z.string(), encryptedToken: z.string(), checkedAt: z.number(), message: z.string() });
const accessRow = accessRequest.extend({ taskId: z.number(), digest: z.string(), signalPending: sqlBoolean });
export type StoredRun = z.infer<typeof runRow>;
export type StoredInput = z.infer<typeof inputRow>;
export type StoredAttempt = z.infer<typeof attemptRow>;
export type StoredApproval = z.infer<typeof approvalRow>;
export type StoredThread = z.infer<typeof threadRow>;
type RunDraft = {
  threadId?: string;
  prompt: string;
  requestKey: string;
  trigger: Run['trigger'];
  retryOf?: string;
  scheduleId?: string;
  files?: ParsedFile[];
  afterEntry?: number;
};

const schema = `
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL, piId INTEGER UNIQUE,
    pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'main'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads(id),
    prompt TEXT NOT NULL, requestKey TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
    trigger TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    submissionId INTEGER UNIQUE, startedAt INTEGER, cancelRequested INTEGER NOT NULL DEFAULT 0,
    error TEXT, retryOf TEXT REFERENCES runs(id), scheduleId TEXT, firstEntry INTEGER, lastEntry INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_thread ON runs(threadId) WHERE status IN ${active};
  CREATE TABLE IF NOT EXISTS run_inputs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id),
    requestKey TEXT NOT NULL UNIQUE, prompt TEXT NOT NULL, createdAt INTEGER NOT NULL,
    afterEntry INTEGER NOT NULL, submissionId INTEGER UNIQUE, entryId INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS run_inputs_run ON run_inputs(runId, id);
  CREATE TABLE IF NOT EXISTS run_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL,
    phase TEXT NOT NULL, afterEntry INTEGER NOT NULL, lastEntry INTEGER, submissionId INTEGER UNIQUE, createdAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS run_attempts_run ON run_attempts(runId, id);
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL,
    mediaType TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, text TEXT NOT NULL, digest TEXT NOT NULL,
    pdfScanPages TEXT NOT NULL DEFAULT '[]', inputId INTEGER REFERENCES run_inputs(id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS attachments_run ON attachments(runId);
  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, time TEXT NOT NULL,
    cadence TEXT NOT NULL, weekday INTEGER, timezone TEXT NOT NULL, enabled INTEGER NOT NULL, nextRunAt INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS schedule_skips (
    scheduleId TEXT NOT NULL, dueAt INTEGER NOT NULL, recordedAt INTEGER NOT NULL,
    PRIMARY KEY (scheduleId, dueAt)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), title TEXT NOT NULL,
    markdown TEXT NOT NULL, sources TEXT NOT NULL, createdAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, markdown TEXT NOT NULL, version INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), taskId INTEGER NOT NULL UNIQUE,
    noteId TEXT NOT NULL REFERENCES notes(id), noteTitle TEXT NOT NULL, version INTEGER NOT NULL,
    before TEXT NOT NULL, after TEXT NOT NULL, digest TEXT NOT NULL, expiresAt INTEGER NOT NULL,
    status TEXT NOT NULL, signalPending INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS inbox (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), approvalId TEXT REFERENCES approvals(id),
    eventKey TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, time INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE IF NOT EXISTS preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1), language TEXT NOT NULL, format TEXT NOT NULL, topics TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tool_receipts (taskId INTEGER PRIMARY KEY, result TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS tool_budget (taskId INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id)) STRICT;
  CREATE TABLE IF NOT EXISTS sources (
    runId TEXT NOT NULL REFERENCES runs(id), url TEXT NOT NULL, title TEXT NOT NULL, accessedAt INTEGER NOT NULL,
    PRIMARY KEY (runId, url)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS github_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1), login TEXT NOT NULL, encryptedToken TEXT NOT NULL,
    checkedAt INTEGER NOT NULL, message TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS permissions (
    id INTEGER PRIMARY KEY CHECK (id = 1), web TEXT NOT NULL, github TEXT NOT NULL, notes TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_imports (
    requestKey TEXT PRIMARY KEY, digest TEXT NOT NULL, notes INTEGER NOT NULL, preferences INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO permissions VALUES (1, 'allow', 'ask', 'ask');
  CREATE TABLE IF NOT EXISTS access_requests (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), taskId INTEGER NOT NULL UNIQUE,
    "group" TEXT NOT NULL, tool TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL,
    expiresAt INTEGER NOT NULL, status TEXT NOT NULL, signalPending INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT OR IGNORE INTO preferences VALUES (1, '简体中文', '', '');
`;

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.#transaction(() => {
      this.#db.exec(schema);
      const runColumns = z.array(z.object({ name: z.string() })).parse(this.#db.prepare('PRAGMA table_info(runs)').all());
      for (const [name, definition] of [['revision', 'INTEGER NOT NULL DEFAULT 0'], ['appliedRevision', 'INTEGER NOT NULL DEFAULT 0'], ['attemptId', 'INTEGER']]) {
        if (!runColumns.some((column) => column.name === name)) this.#db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${definition}`);
      }
      const fileColumns = z.array(z.object({ name: z.string() })).parse(this.#db.prepare('PRAGMA table_info(attachments)').all());
      if (!fileColumns.some(({ name }) => name === 'pdfScanPages')) {
        this.#db.exec("ALTER TABLE attachments ADD COLUMN pdfScanPages TEXT NOT NULL DEFAULT '[]'");
      }
      if (!fileColumns.some(({ name }) => name === 'inputId')) {
        this.#db.exec('ALTER TABLE attachments ADD COLUMN inputId INTEGER REFERENCES run_inputs(id)');
      }
      this.#db.exec(`INSERT OR IGNORE INTO run_inputs (runId, requestKey, prompt, createdAt, afterEntry, submissionId, entryId)
        SELECT id, requestKey, prompt, createdAt, MAX(COALESCE(firstEntry, 1) - 1, 0), submissionId, firstEntry FROM runs
        WHERE NOT EXISTS (SELECT 1 FROM run_inputs i WHERE i.requestKey = runs.requestKey) ORDER BY createdAt, rowid;
        UPDATE attachments SET inputId = (SELECT i.id FROM run_inputs i JOIN runs r ON r.requestKey = i.requestKey WHERE r.id = attachments.runId)
        WHERE inputId IS NULL;`);
      this.#db.exec(`UPDATE runs SET revision = (SELECT MAX(i.id) FROM run_inputs i WHERE i.runId = runs.id) WHERE revision = 0;
        INSERT INTO run_attempts (runId, revision, phase, afterEntry, lastEntry, submissionId, createdAt)
        SELECT r.id, CASE WHEN r.status IN ${active} THEN i.id ELSE r.revision END,
          CASE WHEN r.status IN ${active} THEN 'running' ELSE r.status END,
          MAX(COALESCE(r.firstEntry, 1) - 1, 0), r.lastEntry, r.submissionId, r.createdAt
        FROM runs r JOIN run_inputs i ON i.requestKey = r.requestKey
        WHERE r.submissionId IS NOT NULL AND r.attemptId IS NULL;
        UPDATE runs SET attemptId = (SELECT MAX(a.id) FROM run_attempts a WHERE a.runId = runs.id),
          appliedRevision = COALESCE((SELECT a.revision FROM run_attempts a WHERE a.runId = runs.id ORDER BY a.id DESC LIMIT 1), 0)
        WHERE attemptId IS NULL;`);
      const columns = z.array(z.object({ name: z.string() })).parse(this.#db.prepare('PRAGMA table_info(threads)').all());
      for (const column of ['pinned', 'archived']) {
        if (!columns.some(({ name }) => name === column)) {
          this.#db.exec(`ALTER TABLE threads ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
        }
      }
      if (!columns.some(({ name }) => name === 'kind')) {
        this.#db.exec("ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'main'))");
      }
      this.#db.exec("CREATE UNIQUE INDEX IF NOT EXISTS threads_one_main ON threads(kind) WHERE kind = 'main'");
      const now = Date.now();
      this.#db.prepare(`INSERT INTO threads (id, title, createdAt, updatedAt, kind)
        VALUES (?, '主会话', ?, ?, 'main') ON CONFLICT DO NOTHING`).run(randomUUID(), now, now);
    });
  }

  close(): void { this.#db.close(); }

  getGitHubConnection() { return this.#one(githubRow, 'SELECT * FROM github_connection WHERE id = 1'); }
  saveGitHubConnection(value: z.infer<typeof githubRow>) {
    this.#db.prepare(`INSERT INTO github_connection VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET login = excluded.login, encryptedToken = excluded.encryptedToken,
      checkedAt = excluded.checkedAt, message = excluded.message`)
      .run(value.login, value.encryptedToken, value.checkedAt, value.message);
  }
  deleteGitHubConnection() { this.#db.prepare('DELETE FROM github_connection').run(); }

  dataSummary() {
    return dataSummary.parse(this.#db.prepare(`SELECT
      (SELECT count(*) FROM threads) AS threads, (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM notes) AS notes, (SELECT count(*) FROM attachments) AS attachments,
      (SELECT count(*) FROM schedules) AS schedules, (SELECT count(*) FROM runs WHERE status IN ${active}) AS activeRuns`).get());
  }

  exportMemory() {
    return { version: 1, notes: this.listNotes().map(({ title, markdown }) => ({ title, markdown })), preferences: this.getPreferences() };
  }

  importMemory(input: z.infer<typeof memoryArchive>, key: string) {
    return this.#transaction(() => {
      const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const previous = this.#one(z.object({ digest: z.string(), notes: z.number(), preferences: sqlBoolean }), 'SELECT * FROM memory_imports WHERE requestKey = ?', key);
      if (previous) {
        if (previous.digest !== digest) throw new HttpError(409, '此导入标识已用于另一份文件。');
        return memoryImportResult.parse(previous);
      }
      const insert = this.#db.prepare('INSERT INTO notes (id, title, markdown, version, updatedAt) VALUES (?, ?, ?, 1, ?)');
      for (const item of input.notes) insert.run(randomUUID(), item.title, item.markdown, Date.now());
      if (input.preferences) this.setPreferences(input.preferences);
      const result = { notes: input.notes.length, preferences: input.preferences !== undefined };
      this.#db.prepare('INSERT INTO memory_imports VALUES (?, ?, ?, ?)').run(key, digest, result.notes, +result.preferences);
      return result;
    });
  }

  *#exportRows<T>(kind: string, parser: z.ZodType<T>, sql: string) {
    for (const row of this.#db.prepare(sql).iterate()) yield { kind, value: parser.parse(row) };
  }

  *exportRecords() {
    yield { kind: 'preferences', value: this.getPreferences() };
    yield { kind: 'permissions', value: this.getPermissions() };
    yield* this.#exportRows('thread', threadRow.transform((value) => thread.parse(value)), 'SELECT * FROM threads ORDER BY createdAt');
    yield* this.#exportRows('run', runRow.transform((value) => run.parse(value)), 'SELECT * FROM runs ORDER BY createdAt');
    yield* this.#exportRows('input', inputRow.omit({ requestKey: true, submissionId: true }), 'SELECT * FROM run_inputs ORDER BY id');
    yield* this.#exportRows('attempt', attemptRow.omit({ submissionId: true }), 'SELECT * FROM run_attempts ORDER BY id');
    for (const item of this.listSchedules()) yield { kind: 'schedule', value: item };
    yield* this.#exportRows('note', note, 'SELECT * FROM notes ORDER BY updatedAt');
    yield* this.#exportRows('report', artifactRow, 'SELECT * FROM artifacts ORDER BY createdAt');
    yield* this.#exportRows('source', source.extend({ runId: z.uuid() }), 'SELECT * FROM sources ORDER BY rowid');
    yield* this.#exportRows('inbox', inboxRow, 'SELECT * FROM inbox ORDER BY time');
    yield* this.#exportRows('noteApproval', approval, 'SELECT * FROM approvals ORDER BY rowid');
    yield* this.#exportRows('accessRequest', accessRequest, 'SELECT * FROM access_requests ORDER BY rowid');
    for (const row of this.#db.prepare('SELECT a.*, r.threadId FROM attachments a JOIN runs r ON r.id = a.runId ORDER BY a.rowid').iterate()) {
      const item = fileRow.parse(row);
      yield { kind: 'attachment', value: { ...item, data: item.data.toString('base64') } };
    }
  }

  getPermissions() { return permissions.parse(this.#db.prepare('SELECT web, github, notes FROM permissions WHERE id = 1').get()); }
  setPermissions(value: Permissions) {
    return this.#transaction(() => {
      this.#db.prepare('UPDATE permissions SET web = ?, github = ?, notes = ? WHERE id = 1').run(value.web, value.github, value.notes);
      for (const group of ['web', 'github'] satisfies AccessRequest['group'][]) {
        if (value[group] === 'deny') this.#db.prepare(`UPDATE access_requests SET status = 'rejected', signalPending = 1 WHERE "group" = ? AND status IN ('pending', 'approved')`).run(group);
      }
      if (value.notes === 'deny') this.#db.prepare("UPDATE approvals SET status = 'rejected', signalPending = 1 WHERE status IN ('pending', 'approved')").run();
      return this.getPermissions();
    });
  }
  accessForTask(taskId: number) { return this.#one(accessRow, 'SELECT * FROM access_requests WHERE taskId = ?', taskId); }
  accessRequestsForRun(runId: string) { return this.#all(accessRequest, 'SELECT * FROM access_requests WHERE runId = ? ORDER BY rowid', runId); }
  listAccessRequests() { return this.#all(accessRequest, 'SELECT * FROM access_requests ORDER BY rowid DESC LIMIT 200'); }
  createAccessRequest(input: Omit<z.infer<typeof accessRow>, 'id' | 'status' | 'signalPending'>) {
    return this.#transaction(() => {
      const existing = this.accessForTask(input.taskId);
      if (existing) return existing;
      this.#db.prepare(`INSERT INTO access_requests (id, runId, taskId, "group", tool, scope, digest, expiresAt, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
        .run(randomUUID(), input.runId, input.taskId, input.group, input.tool, input.scope, input.digest, input.expiresAt);
      this.markWaiting(input.runId, true);
      return required(this.accessForTask(input.taskId));
    });
  }
  decideAccessRequest(id: string, decision: 'approved' | 'rejected', now = Date.now()) {
    this.expireApprovals(now);
    return this.#transaction(() => {
      const item = required(this.#one(accessRow, 'SELECT * FROM access_requests WHERE id = ?', id));
      if (item.status === decision || (item.status === 'applied' && decision === 'approved')) return accessRequest.parse(item);
      if (item.status !== 'pending') throw new HttpError(409, '此授权已处理或已过期。');
      const parent = required(this.getRun(item.runId));
      if (parent.cancelRequested || isTerminal(parent.status)) throw new HttpError(409, '任务正在停止或已经结束。');
      if (decision === 'approved' && this.getPermissions()[item.group] === 'deny') throw new HttpError(403, '权限中心已禁止此操作。');
      this.#db.prepare('UPDATE access_requests SET status = ?, signalPending = 1 WHERE id = ?').run(decision, id);
      return accessRequest.parse(required(this.accessForTask(item.taskId)));
    });
  }
  markAccessApplied(taskId: number) {
    this.#db.prepare("UPDATE access_requests SET status = 'applied', signalPending = 0 WHERE taskId = ? AND status = 'approved'").run(taskId);
  }

  #one<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T | undefined {
    const result = this.#db.prepare(sql).get(...bindings);
    return result === undefined ? undefined : parser.parse(result);
  }

  #all<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T[] {
    return parser.array().parse(this.#db.prepare(sql).all(...bindings));
  }

  #transaction<T>(change: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  listThreads() { return this.#all(threadRow, 'SELECT * FROM threads ORDER BY pinned DESC, updatedAt DESC').map((item) => thread.parse(item)); }
  getMainThread() { return thread.parse(required(this.#one(threadRow, "SELECT * FROM threads WHERE kind = 'main'"))); }
  getThread(id: string) { return this.#one(threadRow, 'SELECT * FROM threads WHERE id = ?', id); }
  setConversation(threadId: string, piId: number) {
    this.#db.prepare('UPDATE threads SET piId = ? WHERE id = ?').run(piId, threadId);
  }
  createThread(title: string, at = Date.now()) {
    const result = thread.parse({ id: randomUUID(), title, createdAt: at, updatedAt: at });
    this.#db.prepare('INSERT INTO threads (id, title, createdAt, updatedAt) VALUES (?, ?, ?, ?)')
      .run(result.id, result.title, at, at);
    return result;
  }

  updateThread(id: string, input: ThreadUpdate) {
    const previous = required(this.getThread(id));
    if (previous.kind === 'main' && input.archived === true) throw new HttpError(409, '主会话不能归档。');
    this.#db.prepare('UPDATE threads SET title = ?, pinned = ?, archived = ? WHERE id = ?')
      .run(input.title ?? previous.title, +(input.pinned ?? previous.pinned), +(input.archived ?? previous.archived), id);
    return thread.parse(required(this.getThread(id)));
  }

  deleteThread(id: string): void {
    this.#transaction(() => {
      if (required(this.getThread(id)).kind === 'main') throw new HttpError(409, '主会话不能删除。');
      if (this.#db.prepare(`SELECT 1 FROM runs WHERE threadId = ? AND status IN ${active}`).get(id)) {
        throw new HttpError(409, '请先停止这个会话中正在执行的任务，再删除对话。');
      }
      const runs = 'SELECT id FROM runs WHERE threadId = ?';
      this.#db.prepare(`DELETE FROM inbox WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM approvals WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM access_requests WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM sources WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM artifacts WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM tool_receipts WHERE taskId IN (SELECT taskId FROM tool_budget WHERE runId IN (${runs}))`).run(id);
      this.#db.prepare(`DELETE FROM tool_budget WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM attachments WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM run_inputs WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`DELETE FROM run_attempts WHERE runId IN (${runs})`).run(id);
      this.#db.prepare(`UPDATE runs SET retryOf = NULL WHERE retryOf IN (${runs})`).run(id);
      this.#db.prepare('DELETE FROM runs WHERE threadId = ?').run(id);
      this.#db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    });
  }

  listRuns() { return this.#all(runRow, 'SELECT * FROM runs ORDER BY createdAt DESC LIMIT 200'); }
  getRun(id: string) { return this.#one(runRow, 'SELECT * FROM runs WHERE id = ?', id); }
  filesForRun(runId: string) {
    return this.#all(fileRow, 'SELECT a.*, r.threadId FROM attachments a JOIN runs r ON r.id = a.runId WHERE a.runId = ? ORDER BY a.rowid', runId);
  }
  filesForInput(inputId: number) {
    return this.#all(fileRow, 'SELECT a.*, r.threadId FROM attachments a JOIN runs r ON r.id = a.runId WHERE a.inputId = ? ORDER BY a.rowid', inputId);
  }
  attachmentsForInput(inputId: number) {
    return this.#all(attachment, 'SELECT id, name, mediaType, size FROM attachments WHERE inputId = ? ORDER BY rowid', inputId);
  }
  getInput(key: string) { return this.#one(inputRow, 'SELECT * FROM run_inputs WHERE requestKey = ?', key); }
  inputsForRun(runId: string) { return this.#all(inputRow, 'SELECT * FROM run_inputs WHERE runId = ? ORDER BY id', runId); }
  inputsForThread(threadId: string) {
    return this.#all(inputRow, 'SELECT i.* FROM run_inputs i JOIN runs r ON r.id = i.runId WHERE r.threadId = ? ORDER BY i.id', threadId);
  }
  setInputEntry(id: number, entryId: number) {
    this.#db.prepare('UPDATE run_inputs SET entryId = ? WHERE id = ? AND entryId IS NULL').run(entryId, id);
  }
  getFile(id: string) {
    return this.#one(fileRow, 'SELECT a.*, r.threadId FROM attachments a JOIN runs r ON r.id = a.runId WHERE a.id = ?', id);
  }
  activeByPiId(piId: number) {
    return this.#one(runRow, `SELECT r.* FROM runs r JOIN threads t ON t.id = r.threadId
      WHERE t.piId = ? AND r.status IN ${active}`, piId);
  }
  activeRuns() {
    return this.#all(runRow, `SELECT * FROM runs WHERE status IN ${active} ORDER BY createdAt`);
  }
  #createRun(draft: RunDraft, now: number): StoredRun {
    const previousInput = this.getInput(draft.requestKey);
    if (previousInput) {
      const existing = required(this.getRun(previousInput.runId));
      const initial = previousInput.requestKey === existing.requestKey;
      if (previousInput.prompt !== draft.prompt || (draft.threadId && existing.threadId !== draft.threadId)
        || (initial ? existing.trigger !== draft.trigger || existing.retryOf !== (draft.retryOf ?? null)
          || existing.scheduleId !== (draft.scheduleId ?? null) : draft.trigger !== 'manual' || draft.retryOf !== undefined || draft.scheduleId !== undefined)
        || JSON.stringify(this.filesForInput(previousInput.id).map(({ name, digest }) => ({ name, digest }))) !== JSON.stringify((draft.files ?? []).map(({ name, digest }) => ({ name, digest })))) {
        throw new HttpError(409, '此提交标识已用于另一项任务。');
      }
      return existing;
    }
    const threadId = draft.threadId ?? this.createThread([...draft.prompt].slice(0, 42).join(''), now).id;
    required(this.getThread(threadId));
    const ongoing = this.#one(runRow, `SELECT * FROM runs WHERE threadId = ? AND status IN ${active}`, threadId);
    if (ongoing) {
      if (ongoing.cancelRequested || draft.trigger !== 'manual' || draft.retryOf || draft.scheduleId) {
        throw new HttpError(409, '这个会话的任务正在停止或无法接收新消息，请稍后再发送。');
      }
      this.#addInput(ongoing.id, draft, now);
      this.#db.prepare('UPDATE runs SET updatedAt = ? WHERE id = ?').run(now, ongoing.id);
      this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, threadId);
      return required(this.getRun(ongoing.id));
    }
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO runs
      (id, threadId, prompt, requestKey, status, trigger, createdAt, updatedAt, retryOf, scheduleId)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`)
      .run(id, threadId, draft.prompt, draft.requestKey, draft.trigger, now, now, draft.retryOf ?? null, draft.scheduleId ?? null);
    this.#addInput(id, draft, now);
    this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, threadId);
    return required(this.getRun(id));
  }
  #addInput(runId: string, draft: RunDraft, now: number) {
    this.#db.prepare('INSERT INTO run_inputs (runId, requestKey, prompt, createdAt, afterEntry) VALUES (?, ?, ?, ?, ?)')
      .run(runId, draft.requestKey, draft.prompt, now, draft.afterEntry ?? 0);
    const input = required(this.getInput(draft.requestKey));
    this.#db.prepare('UPDATE runs SET revision = ? WHERE id = ?').run(input.id, runId);
    for (const file of draft.files ?? []) {
      this.#db.prepare('INSERT INTO attachments (id, runId, name, mediaType, size, data, text, digest, pdfScanPages, inputId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), runId, file.name, file.mediaType, file.size, file.data, file.text, file.digest, JSON.stringify(file.pdfScanPages), input.id);
    }
  }
  createRun(draft: RunDraft, now = Date.now()) {
    return this.#transaction(() => this.#createRun(draft, now));
  }
  attemptsForRun(runId: string) { return this.#all(attemptRow, 'SELECT * FROM run_attempts WHERE runId = ? ORDER BY id', runId); }
  attemptsForThread(threadId: string) {
    return this.#all(attemptRow, 'SELECT a.* FROM run_attempts a JOIN runs r ON r.id = a.runId WHERE r.threadId = ? ORDER BY a.id', threadId);
  }
  currentAttempt(runId: string) { return this.#one(attemptRow, 'SELECT a.* FROM run_attempts a JOIN runs r ON r.attemptId = a.id WHERE r.id = ?', runId); }
  isSuperseding(item: StoredRun): boolean {
    const attempt = this.currentAttempt(item.id);
    return Boolean(attempt && (attempt.revision !== item.revision || attempt.phase === 'superseding'));
  }
  createAttempt(runId: string, afterEntry: number): StoredAttempt {
    return this.#transaction(() => {
      const item = required(this.getRun(runId));
      this.#db.prepare("INSERT INTO run_attempts (runId, revision, phase, afterEntry, createdAt) VALUES (?, ?, 'preparing', ?, ?)")
        .run(runId, item.revision, afterEntry, Date.now());
      const attempt = required(this.#one(attemptRow, 'SELECT * FROM run_attempts WHERE runId = ? ORDER BY id DESC LIMIT 1', runId));
      this.#db.prepare('UPDATE runs SET attemptId = ? WHERE id = ?').run(attempt.id, runId);
      return attempt;
    });
  }
  setAttemptPhase(id: number, phase: StoredAttempt['phase'], lastEntry: number | null = null) {
    this.#db.prepare('UPDATE run_attempts SET phase = ?, lastEntry = COALESCE(?, lastEntry) WHERE id = ?').run(phase, lastEntry, id);
  }
  dispatchAttempt(attempt: StoredAttempt, submissionId: number) {
    this.#transaction(() => {
      this.#db.prepare("UPDATE run_attempts SET submissionId = ?, phase = 'running' WHERE id = ?").run(submissionId, attempt.id);
      this.#db.prepare(`UPDATE runs SET submissionId = ?, appliedRevision = ?, startedAt = COALESCE(startedAt, ?),
        status = 'running', updatedAt = ? WHERE id = ? AND status IN ${active}`)
        .run(submissionId, attempt.revision, Date.now(), Date.now(), attempt.runId);
    });
  }
  cancelPendingApprovals(runId: string) {
    this.#db.prepare("UPDATE approvals SET status = 'cancelled', signalPending = 0 WHERE runId = ? AND status IN ('pending', 'approved')").run(runId);
    this.#db.prepare("UPDATE access_requests SET status = 'cancelled', signalPending = 0 WHERE runId = ? AND status IN ('pending', 'approved')").run(runId);
  }
  retryRun(previousId: string, requestKey: string, afterEntry: number) {
    return this.#transaction(() => {
      const previous = required(this.getRun(previousId));
      const inputs = this.inputsForRun(previousId);
      const first = required(inputs[0]);
      const now = Date.now();
      const item = this.#createRun({ threadId: previous.threadId, prompt: first.prompt, requestKey, trigger: 'manual',
        retryOf: previousId, files: this.filesForInput(first.id), afterEntry }, now);
      for (const input of inputs.slice(1)) this.#createRun({ threadId: item.threadId, prompt: input.prompt,
        requestKey: `${requestKey}:input:${input.id}`, trigger: 'manual', files: this.filesForInput(input.id), afterEntry }, now);
      return required(this.getRun(item.id));
    });
  }
  markDispatched(id: string, submissionId: number, at = Date.now()) {
    this.#transaction(() => {
      this.#db.prepare(`UPDATE runs SET submissionId = ?, startedAt = COALESCE(startedAt, ?),
        status = CASE WHEN status = 'queued' THEN 'running' ELSE status END, updatedAt = ?
        WHERE id = ? AND status IN ${active}`).run(submissionId, at, at, id);
      this.#db.prepare('UPDATE run_inputs SET submissionId = ? WHERE requestKey = (SELECT requestKey FROM runs WHERE id = ?)').run(submissionId, id);
    });
  }
  setFirstEntry(id: string, entry: number) {
    this.#db.prepare('UPDATE runs SET firstEntry = ? WHERE id = ? AND firstEntry IS NULL').run(entry, id);
    this.#db.prepare('UPDATE run_inputs SET entryId = ? WHERE requestKey = (SELECT requestKey FROM runs WHERE id = ?) AND entryId IS NULL').run(entry, id);
  }
  markWaiting(id: string, waiting: boolean, at = Date.now()) {
    const state = waiting ? 'waiting_approval' : 'running';
    this.#db.prepare(`UPDATE runs SET status = ?, updatedAt = ?
      WHERE id = ? AND status IN ('running', 'waiting_approval') AND status != ?`).run(state, at, id, state);
  }
  requestCancel(id: string, at = Date.now()) {
    this.#db.prepare(`UPDATE runs SET cancelRequested = 1, updatedAt = ?
      WHERE id = ? AND status IN ${active} AND cancelRequested = 0`).run(at, id);
    return required(this.getRun(id));
  }
  finishRun(item: StoredRun, state: Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'>, error: string | null, lastEntry: number | null = null) {
    return this.#transaction(() => {
      const now = Date.now();
      const changed = this.#db.prepare(`UPDATE runs SET status = ?, error = ?, updatedAt = ?, lastEntry = ?
        WHERE id = ? AND status IN ${active}`).run(state, error, now, lastEntry, item.id);
      if (!changed.changes) return;
      this.#db.prepare(`UPDATE approvals SET status = 'cancelled', signalPending = 0 WHERE runId = ?
        AND status IN ('pending', 'approved')`).run(item.id);
      this.#db.prepare(`UPDATE access_requests SET status = 'cancelled', signalPending = 0 WHERE runId = ?
        AND status IN ('pending', 'approved')`).run(item.id);
      this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, item.threadId);
      if (item.trigger !== 'manual') this.#notify(item.id, state === 'succeeded' ? 'result' : 'failure', now);
    });
  }

  listSchedules(): Schedule[] {
    return this.#all(scheduleRow, 'SELECT * FROM schedules ORDER BY title').map((row) => schedule.parse({
      ...row, period: row.cadence === 'daily' ? { kind: 'daily' } : { kind: 'weekly', weekday: row.weekday },
    }));
  }
  getSchedule(id: string) { return this.listSchedules().find((item) => item.id === id); }
  writeSchedule(input: ScheduleInput, id: string = randomUUID(), now = Date.now()) {
    const previous = this.getSchedule(id);
    const weekday = input.period.kind === 'weekly' ? input.period.weekday : null;
    const sameTiming = previous?.enabled && previous.time === input.time && previous.timezone === input.timezone
      && JSON.stringify(previous.period) === JSON.stringify(input.period);
    const next = input.enabled ? (sameTiming ? previous.nextRunAt : nextOccurrence(input, now)) : null;
    this.#db.prepare(`INSERT INTO schedules VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, prompt = excluded.prompt, time = excluded.time,
      cadence = excluded.cadence, weekday = excluded.weekday, timezone = excluded.timezone,
      enabled = excluded.enabled, nextRunAt = excluded.nextRunAt`)
      .run(id, input.title, input.prompt, input.time, input.period.kind, weekday, input.timezone, +input.enabled, next);
    return required(this.getSchedule(id));
  }
  deleteSchedule(id: string) {
    this.#db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }
  enqueueDue(now: number): void {
    for (const item of this.listSchedules()) {
      if (item.nextRunAt === null || item.nextRunAt > now) continue;
      const first = item.nextRunAt;
      const cutoff = now - 86_400_000;
      let latest = first < cutoff ? nextOccurrence(item, cutoff - 1) : first;
      let next = nextOccurrence(item, latest);
      while (next <= now) { latest = next; next = nextOccurrence(item, latest); }
      this.#transaction(() => {
        const changed = this.#db.prepare('UPDATE schedules SET nextRunAt = ? WHERE id = ? AND nextRunAt = ? AND enabled = 1')
          .run(latest > now ? latest : next, item.id, first);
        if (!changed.changes) return;
        if (first < latest) this.#db.prepare('INSERT OR IGNORE INTO schedule_skips VALUES (?, ?, ?)').run(item.id, first, now);
        if (latest <= now) this.#createRun({
          trigger: 'schedule', requestKey: `schedule:${item.id}:${latest}`, prompt: item.prompt, scheduleId: item.id,
        }, now);
      });
    }
  }

  getPreferences() { return preferences.parse(this.#db.prepare('SELECT * FROM preferences WHERE id = 1').get()); }
  setPreferences(input: Preferences) {
    this.#db.prepare('UPDATE preferences SET language = ?, format = ?, topics = ? WHERE id = 1')
      .run(input.language, input.format, input.topics);
    return this.getPreferences();
  }

  #notify(runId: string, kind: 'approval' | 'result' | 'failure', at: number, approvalId?: string) {
    this.#db.prepare('INSERT OR IGNORE INTO inbox (id, runId, approvalId, eventKey, kind, time) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), runId, approvalId ?? null, `${kind}:${approvalId ?? runId}`, kind, at);
  }
  listInbox() { return this.#all(inboxRow, 'SELECT * FROM inbox ORDER BY time DESC LIMIT 200'); }
  markRead(id: string) { this.#db.prepare('UPDATE inbox SET read = 1 WHERE id = ?').run(id); }
  getApproval(id: string) { return this.#one(approvalRow, 'SELECT * FROM approvals WHERE id = ?', id); }
  approvalForTask(taskId: number) { return this.#one(approvalRow, 'SELECT * FROM approvals WHERE taskId = ?', taskId); }
  approvalsForRun(runId: string) {
    return this.#all(approval, 'SELECT * FROM approvals WHERE runId = ? ORDER BY expiresAt', runId);
  }
  pendingSignals() { return [...this.#all(approvalRow, 'SELECT * FROM approvals WHERE signalPending = 1'), ...this.#all(accessRow, 'SELECT * FROM access_requests WHERE signalPending = 1')]; }
  markSignalSent(id: string) {
    this.#db.prepare('UPDATE approvals SET signalPending = 0 WHERE id = ?').run(id);
    this.#db.prepare('UPDATE access_requests SET signalPending = 0 WHERE id = ?').run(id);
  }
  expireApprovals(now = Date.now()) {
    this.#db.prepare(`UPDATE approvals SET status = 'expired', signalPending = 0
      WHERE status IN ('pending', 'approved') AND expiresAt <= ?`).run(now);
    this.#db.prepare(`UPDATE access_requests SET status = 'expired', signalPending = 0
      WHERE status IN ('pending', 'approved') AND expiresAt <= ?`).run(now);
  }
  createApproval({ runId, taskId, note: target, after, digest, expiresAt }: {
    runId: string; taskId: number; note: z.infer<typeof note>; after: string; digest: string; expiresAt: number;
  }): StoredApproval {
    return this.#transaction(() => {
      const existing = this.approvalForTask(taskId);
      if (existing) return existing;
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO approvals
        (id, runId, taskId, noteId, noteTitle, version, before, after, digest, expiresAt, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`)
        .run(id, runId, taskId, target.id, target.title, target.version, target.markdown, after, digest, expiresAt);
      this.#notify(runId, 'approval', Date.now(), id);
      this.markWaiting(runId, true);
      return required(this.getApproval(id));
    });
  }
  decideApproval(id: string, decision: 'approved' | 'rejected', now = Date.now()) {
    this.expireApprovals(now);
    return this.#transaction(() => {
      const item = required(this.getApproval(id));
      if (item.status === decision || (item.status === 'applied' && decision === 'approved')) return item;
      if (item.status !== 'pending') throw new HttpError(409, '此确认事项已处理或已过期。');
      const parent = required(this.getRun(item.runId));
      if (parent.cancelRequested || isTerminal(parent.status)) throw new HttpError(409, '任务正在停止或已经结束。');
      this.#db.prepare('UPDATE approvals SET status = ?, signalPending = 1 WHERE id = ?').run(decision, id);
      this.#db.prepare('UPDATE inbox SET read = 1 WHERE approvalId = ?').run(id);
      return required(this.getApproval(id));
    });
  }

  toolReceipt(taskId: number) {
    return this.#one(receipt, 'SELECT result FROM tool_receipts WHERE taskId = ?', taskId)?.result;
  }
  #recordToolReceipt(taskId: number, result: string) {
    this.#db.prepare('INSERT INTO tool_receipts VALUES (?, ?)').run(taskId, result);
    return result;
  }
  reserveTool(runId: string, taskId: number): boolean {
    return this.#transaction(() => {
      const parent = this.getRun(runId);
      if (!parent || parent.cancelRequested || isTerminal(parent.status)) return false;
      if (this.#db.prepare('SELECT 1 FROM tool_budget WHERE taskId = ?').get(taskId)) return true;
      const count = this.#one(z.object({ value: z.number() }), 'SELECT count(*) AS value FROM tool_budget WHERE runId = ?', runId);
      if (count && count.value >= 20) return false;
      this.#db.prepare('INSERT INTO tool_budget VALUES (?, ?)').run(taskId, runId);
      return true;
    });
  }
  storeSources(runId: string, records: Source[]): void {
    const insert = this.#db.prepare(`INSERT INTO sources VALUES (?, ?, ?, ?)
      ON CONFLICT (runId, url) DO UPDATE SET title = excluded.title, accessedAt = excluded.accessedAt`);
    this.#transaction(() => { for (const item of records) insert.run(runId, item.url, item.title, item.accessedAt); });
  }
  findSource(runId: string, url: string) {
    return this.#one(source, 'SELECT * FROM sources WHERE runId = ? AND url = ?', runId, url);
  }
  artifactsForRun(runId: string) {
    return this.#all(artifactRow, 'SELECT * FROM artifacts WHERE runId = ? ORDER BY createdAt', runId);
  }
  getArtifact(id: string): Artifact | undefined {
    return this.#one(artifactRow, 'SELECT * FROM artifacts WHERE id = ?', id);
  }
  createReport({ taskId, runId, title, markdown, urls }: {
    taskId: number; runId: string; title: string; markdown: string; urls: string[];
  }): string {
    return this.#transaction(() => {
      const existing = this.toolReceipt(taskId);
      if (existing !== undefined) return existing;
      const item = required(this.getRun(runId));
      if (item.cancelRequested || isTerminal(item.status)) throw new HttpError(409, '任务已停止。');
      const sources = [...new Set(urls)].map((url) => required(this.findSource(runId, url), '来源不属于当前任务。'));
      const id = randomUUID();
      this.#db.prepare('INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, runId, title, markdown, JSON.stringify(sources), Date.now());
      return this.#recordToolReceipt(taskId, `报告已保存。编号 ${id}`);
    });
  }
  listNotes() { return this.#all(note, 'SELECT * FROM notes ORDER BY updatedAt DESC'); }
  getNote(id: string) { return this.#one(note, 'SELECT * FROM notes WHERE id = ?', id); }
  saveNote(artifactId: string) {
    return this.#transaction(() => {
      const report = required(this.getArtifact(artifactId));
      const existing = this.getNote(artifactId);
      if (existing) return existing;
      this.#db.prepare('INSERT INTO notes VALUES (?, ?, ?, 1, ?)')
        .run(artifactId, report.title, report.markdown, Date.now());
      return required(this.getNote(artifactId));
    });
  }
  replaceNote({ taskId, runId, digest }: { taskId: number; runId: string; digest: string }): string {
    return this.#transaction(() => {
      const existing = this.toolReceipt(taskId);
      if (existing !== undefined) return existing;
      if (this.getPermissions().notes === 'deny') throw new HttpError(403, '权限中心已禁止覆盖笔记。');
      const item = required(this.approvalForTask(taskId));
      const parent = required(this.getRun(runId));
      if (item.status !== 'approved' || item.runId !== runId || item.digest !== digest
        || item.expiresAt <= Date.now() || parent.cancelRequested || this.isSuperseding(parent) || isTerminal(parent.status)) {
        throw new HttpError(409, '此修改的确认已失效。');
      }
      const now = Date.now();
      const changed = this.#db.prepare('UPDATE notes SET markdown = ?, version = version + 1, updatedAt = ? WHERE id = ? AND version = ?')
        .run(item.after, now, item.noteId, item.version);
      this.#db.prepare('UPDATE approvals SET status = ? WHERE id = ?')
        .run(changed.changes ? 'applied' : 'conflict', item.id);
      return this.#recordToolReceipt(taskId, changed.changes ? '笔记已更新。' : '笔记已有新版本，修改未执行。');
    });
  }
}
