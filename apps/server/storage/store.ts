import { sqlBoolean, sqliteQueries } from './sqlite-helpers.ts';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  accessRequest, artifact, attachment, executionAttempt, executionMode, id, runInboxItem, occurrence, isTerminal, operation, permissions, preferences, run, source, subagent, thread, title,
} from '../../../packages/contracts/index.ts';
import type { Artifact, ExecutionMode, InboxPage, Preferences, Run, RunStatus, Schedule, ScheduleInput, Source, ThreadUpdate } from '../../../packages/contracts/index.ts';
import { HttpError, required } from '../errors.ts';
import { indexScheduleRequests, installPlans, Plans, reminderRow, reminderQuery } from './plans.ts';
import type { ParsedFile } from '../attachments/attachments.ts';
import { documentContent } from '../attachments/attachments.ts';
import { dataSummary, memoryImport, memoryImportResult } from '../../../packages/contracts/data.ts';
import { EXECUTION_BUDGET_MS, MAX_RETRIES, retryDelay } from '../agent/execution-policy.ts';
import { contextSnapshot, memoryWrite } from '../agent/workspace-memory.ts';
import { modelUpdate } from '../../../packages/contracts/model.ts';
import { executionModel } from '../../../packages/contracts/providers.ts';
import { MailDrafts } from './mail-drafts.ts';
import type { MailSender } from './mail-drafts.ts';
import { MemoryStore, migrateMemoryPhase1, migrateMemoryPhase2, migrateMemoryPhase3, normalizedMemoryHash } from './memory-store.ts';
import { ConnectorStore, migrateConnectorsUnified } from './connectors-store.ts';
import { FollowUps, installFollowUps } from './follow-ups.ts';
import { installWatches, Watches } from './watches.ts';
import type { MailContent } from '../../../packages/contracts/mail.ts';

const active = "('queued', 'running', 'retry_wait', 'waiting_approval')";
const sqliteId = z.number().int().positive().nullable();
const threadRow = thread.extend({ piId: sqliteId, pinned: sqlBoolean, archived: sqlBoolean });
const runRow = run.extend({
  cancelRequested: sqlBoolean, submissionId: sqliteId, startedAt: z.number().nullable(), requestKey: z.string(),
  scheduleId: z.string().nullable(), firstEntry: sqliteId, lastEntry: sqliteId,
  waitingSince: z.number().nullable(),
  executionMode: executionMode.nullable(),
});
const inputRow = z.object({
  timezone: z.string().nullable(),
  id: z.number().int().positive(), runId: z.uuid(), requestKey: z.string(), prompt: z.string(),
  createdAt: z.number(), afterEntry: z.number(), submissionId: sqliteId, entryId: sqliteId,
});
const attemptRow = executionAttempt.extend({
  afterEntry: z.number(), lastEntry: sqliteId, submissionId: sqliteId, createdAt: z.number(),
});
const operationRow = operation.extend({ arguments: z.string() });
const legacyNote = z.object({ id, title, markdown: z.string(), version: z.number(), updatedAt: z.number() });
const legacyNoteApproval = z.object({
  id, runId: id, noteId: id, noteTitle: title, version: z.number(),
  before: z.string(), after: z.string(), expiresAt: z.number(),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'applied', 'conflict', 'cancelled']),
});
const inboxRow = runInboxItem.extend({ read: sqlBoolean });
const jsonSources = z.string().transform((value) => source.array().parse(JSON.parse(value)));
const artifactRow = artifact.extend({ sources: jsonSources });
const fileRow = attachment.extend({
  runId: z.uuid(), threadId: z.uuid(), data: z.instanceof(Uint8Array).transform((value) => Buffer.from(value)), text: z.string(), digest: z.string(),
  pdfScanPages: z.string().transform((value) => documentContent.shape.pdfScanPages.parse(JSON.parse(value))),
});
const subagentRow = subagent.omit({ status: true, delivered: true }).extend({
  ownerTaskId: z.number().int().positive(), parentAttemptId: z.number().int().positive(), parentRevision: z.number().int().positive(),
  attachmentIds: z.string().transform((value) => z.uuid().array().parse(JSON.parse(value))),
  deliveredEntry: sqliteId, signalSent: sqlBoolean,
});
export type StoredSubagent = z.infer<typeof subagentRow>;
const receipt = z.object({ result: z.string() });
const idRow = z.object({ id: z.string() });
const accessRow = accessRequest.extend({ taskId: z.number(), digest: z.string(), signalPending: sqlBoolean });
export type StoredRun = z.infer<typeof runRow>;
export type StoredInput = z.infer<typeof inputRow>;
export type StoredAttempt = z.infer<typeof attemptRow>;
export type StoredThread = z.infer<typeof threadRow>;
type RunDraft = {
  threadId?: string;
  prompt: string;
  requestKey: string;
  timezone?: string;
  trigger: Run['trigger'];
  retryOf?: string;
  scheduleId?: string;
  files?: ParsedFile[];
  afterEntry?: number;
  executionMode?: ExecutionMode;
};

const schema = `
  CREATE TABLE IF NOT EXISTS model_data (key TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS run_models (runId TEXT PRIMARY KEY REFERENCES runs(id), data TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS model_settings (
    id TEXT PRIMARY KEY, reasoning TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workspace_snapshots (
    runId TEXT PRIMARY KEY REFERENCES runs(id), snapshot TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_writes (
    taskId INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), data TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_records (
    id TEXT PRIMARY KEY, sourceRunId TEXT NOT NULL, contentHash TEXT NOT NULL, forgotten INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  ) STRICT;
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
    error TEXT, retryOf TEXT REFERENCES runs(id), scheduleId TEXT, firstEntry INTEGER, lastEntry INTEGER,
    executionMode TEXT CHECK (executionMode IN ('manual', 'full'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pi_deletions (conversationId INTEGER PRIMARY KEY) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_thread ON runs(threadId) WHERE status IN ${active};
  CREATE TABLE IF NOT EXISTS subagents (
    id TEXT PRIMARY KEY, parentRunId TEXT NOT NULL REFERENCES runs(id), parentThreadId TEXT NOT NULL REFERENCES threads(id),
    childRunId TEXT NOT NULL UNIQUE REFERENCES runs(id), childThreadId TEXT NOT NULL UNIQUE REFERENCES threads(id),
    ownerTaskId INTEGER NOT NULL UNIQUE, parentAttemptId INTEGER NOT NULL, parentRevision INTEGER NOT NULL,
    title TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('foreground', 'background')), attachmentIds TEXT NOT NULL,
    createdAt INTEGER NOT NULL, result TEXT, deliveredEntry INTEGER, signalSent INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS subagents_parent_run ON subagents(parentRunId);
  CREATE INDEX IF NOT EXISTS subagents_parent_thread ON subagents(parentThreadId);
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
  CREATE TABLE IF NOT EXISTS tool_operations (
    id TEXT PRIMARY KEY, taskId INTEGER NOT NULL UNIQUE, callId TEXT NOT NULL, runId TEXT NOT NULL REFERENCES runs(id),
    attemptId INTEGER NOT NULL, revision INTEGER NOT NULL, tool TEXT NOT NULL, arguments TEXT NOT NULL,
    replay TEXT NOT NULL, status TEXT NOT NULL, result TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tool_operations_run ON tool_operations(runId, revision);
  CREATE TABLE IF NOT EXISTS tool_budget (taskId INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id)) STRICT;
  CREATE TABLE IF NOT EXISTS sources (
    runId TEXT NOT NULL REFERENCES runs(id), url TEXT NOT NULL, title TEXT NOT NULL, accessedAt INTEGER NOT NULL,
    PRIMARY KEY (runId, url)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS github_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1), login TEXT NOT NULL, encryptedToken TEXT NOT NULL,
    checkedAt INTEGER NOT NULL, message TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS github_app (
    id INTEGER PRIMARY KEY CHECK (id = 1), encryptedCredentials TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS google_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1), subject TEXT NOT NULL, email TEXT NOT NULL,
    encryptedCredential TEXT NOT NULL, services TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS permissions (
    id INTEGER PRIMARY KEY CHECK (id = 1), web TEXT NOT NULL, github TEXT NOT NULL, notes TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS execution_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('manual', 'full'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_imports (
    requestKey TEXT PRIMARY KEY, digest TEXT NOT NULL, notes INTEGER NOT NULL, preferences INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO permissions (id, web, github, notes) VALUES (1, 'allow', 'ask', 'ask');
  CREATE TABLE IF NOT EXISTS access_requests (
    id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id), taskId INTEGER NOT NULL UNIQUE,
    "group" TEXT NOT NULL, tool TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL,
    expiresAt INTEGER NOT NULL, status TEXT NOT NULL, signalPending INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT OR IGNORE INTO preferences VALUES (1, '简体中文', '', '');
`;

const userVersion = z.object({ user_version: z.number().int().nonnegative() });

function readUserVersion(db: DatabaseSync): number {
  return userVersion.parse(db.prepare('PRAGMA user_version').get()).user_version;
}

function migrateIntegrity(db: DatabaseSync): void {
  if (db.prepare('PRAGMA foreign_key_check').get()) {
    // Visit parents before dependants. Removing a parent can expose another broken reference.
    for (const table of [
      'runs', 'run_inputs', 'approvals', 'inbox', 'attachments', 'run_attempts', 'subagents',
      'run_models', 'workspace_snapshots', 'memory_writes', 'artifacts', 'tool_operations', 'tool_budget',
      'sources', 'access_requests', 'mail_drafts', 'memory_batch_files', 'connector_services',
    ]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
      // Keep valid runs and attachments even when an optional link has lost its target.
      if (table === 'runs') db.exec('UPDATE runs SET retryOf = NULL WHERE retryOf NOT IN (SELECT id FROM runs)');
      if (table === 'attachments') db.exec('UPDATE attachments SET inputId = NULL WHERE inputId NOT IN (SELECT id FROM run_inputs)');
      const broken = `SELECT rowid FROM pragma_foreign_key_check('${table}')`;
      if (!db.prepare(broken).get()) continue;
      db.exec(`CREATE TABLE orphaned_v9_${table} AS SELECT rowid AS originalRowId, * FROM ${table} WHERE rowid IN (${broken});
        DELETE FROM ${table} WHERE rowid IN (SELECT originalRowId FROM orphaned_v9_${table});`);
      if (table === 'runs') db.exec('UPDATE runs SET retryOf = NULL WHERE retryOf IN (SELECT id FROM orphaned_v9_runs)');
    }
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Unresolved foreign key violations during migration.');
  }

  const columns = db.prepare('PRAGMA table_info(access_requests)').all();
  if (columns.length && !columns.some(column => column.name === 'revision')) {
    // Older read approvals lack operation receipts. Conservatively associate them with the last applied revision.
    db.exec(`ALTER TABLE access_requests ADD COLUMN revision INTEGER;
      UPDATE access_requests SET revision = COALESCE(
        (SELECT revision FROM tool_operations WHERE taskId = access_requests.taskId AND runId = access_requests.runId),
        (SELECT COALESCE(NULLIF(appliedRevision, 0), revision) FROM runs WHERE id = access_requests.runId)
      );`);
  }
}

const migrations: readonly ((db: DatabaseSync) => void)[] = [
  (db) => {
    db.exec(schema);
    const permissionColumns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(permissions)').all());
    for (const name of ['gmail', 'calendar']) {
      if (!permissionColumns.some((column) => column.name === name)) db.exec(`ALTER TABLE permissions ADD COLUMN ${name} TEXT NOT NULL DEFAULT 'ask'`);
    }
    const runColumns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(runs)').all());
    for (const [name, definition] of [['revision', 'INTEGER NOT NULL DEFAULT 0'], ['appliedRevision', 'INTEGER NOT NULL DEFAULT 0'], ['attemptId', 'INTEGER'],
      ['retryCount', 'INTEGER NOT NULL DEFAULT 0'], ['maxRetries', `INTEGER NOT NULL DEFAULT ${MAX_RETRIES}`],
      ['nextRetryAt', 'INTEGER'], ['deadlineAt', 'INTEGER'], ['lastErrorCode', 'TEXT'], ['waitingSince', 'INTEGER'],
      ['executionMode', "TEXT CHECK (executionMode IN ('manual', 'full'))"]]) {
      if (!runColumns.some((column) => column.name === name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${definition}`);
    }
    const attemptColumns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(run_attempts)').all());
    for (const [name, definition] of [['reason', "TEXT NOT NULL DEFAULT 'initial'"], ['finishedAt', 'INTEGER'], ['errorCode', 'TEXT'], ['error', 'TEXT']]) {
      if (!attemptColumns.some((column) => column.name === name)) db.exec(`ALTER TABLE run_attempts ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`DROP INDEX runs_one_active_thread;
      CREATE UNIQUE INDEX runs_one_active_thread ON runs(threadId) WHERE status IN ${active}`);
    const fileColumns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(attachments)').all());
    if (!fileColumns.some(({ name }) => name === 'pdfScanPages')) {
      db.exec("ALTER TABLE attachments ADD COLUMN pdfScanPages TEXT NOT NULL DEFAULT '[]'");
    }
    if (!fileColumns.some(({ name }) => name === 'inputId')) {
      db.exec('ALTER TABLE attachments ADD COLUMN inputId INTEGER REFERENCES run_inputs(id)');
    }
    db.exec(`INSERT OR IGNORE INTO run_inputs (runId, requestKey, prompt, createdAt, afterEntry, submissionId, entryId)
      SELECT id, requestKey, prompt, createdAt, MAX(COALESCE(firstEntry, 1) - 1, 0), submissionId, firstEntry FROM runs
      WHERE NOT EXISTS (SELECT 1 FROM run_inputs i WHERE i.requestKey = runs.requestKey) ORDER BY createdAt, rowid;
      UPDATE attachments SET inputId = (SELECT i.id FROM run_inputs i JOIN runs r ON r.requestKey = i.requestKey WHERE r.id = attachments.runId)
      WHERE inputId IS NULL;`);
    db.exec(`UPDATE runs SET revision = (SELECT MAX(i.id) FROM run_inputs i WHERE i.runId = runs.id) WHERE revision = 0;
      INSERT INTO run_attempts (runId, revision, phase, afterEntry, lastEntry, submissionId, createdAt)
      SELECT r.id, CASE WHEN r.status IN ${active} THEN i.id ELSE r.revision END,
        CASE WHEN r.status IN ${active} THEN 'running' ELSE r.status END,
        MAX(COALESCE(r.firstEntry, 1) - 1, 0), r.lastEntry, r.submissionId, r.createdAt
      FROM runs r JOIN run_inputs i ON i.requestKey = r.requestKey
      WHERE r.submissionId IS NOT NULL AND r.attemptId IS NULL;
      UPDATE runs SET attemptId = (SELECT MAX(a.id) FROM run_attempts a WHERE a.runId = runs.id),
        appliedRevision = COALESCE((SELECT a.revision FROM run_attempts a WHERE a.runId = runs.id ORDER BY a.id DESC LIMIT 1), 0)
      WHERE attemptId IS NULL;`);
    const columns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(threads)').all());
    for (const column of ['pinned', 'archived']) {
      if (!columns.some(({ name }) => name === column)) {
        db.exec(`ALTER TABLE threads ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
      }
    }
    if (!columns.some(({ name }) => name === 'kind')) {
      db.exec("ALTER TABLE threads ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'main'))");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS threads_one_main ON threads(kind) WHERE kind = 'main'");
    // Stop only runs with unfinished approvals for the retired note tool before Pi resumes.
    db.exec(`UPDATE runs SET cancelRequested = 1 WHERE status IN ${active}
      AND id IN (SELECT runId FROM approvals WHERE status IN ('pending', 'approved') OR signalPending = 1);
      UPDATE approvals SET status = 'cancelled' WHERE status IN ('pending', 'approved');
      UPDATE approvals SET signalPending = 0 WHERE signalPending = 1;`);
    const now = Date.now();
    db.prepare(`INSERT INTO threads (id, title, createdAt, updatedAt, kind)
      VALUES (?, '主会话', ?, ?, 'main') ON CONFLICT DO NOTHING`).run(randomUUID(), now, now);
  },
  (db) => {
    migrateMemoryPhase1(db);
  },
  (db) => {
    migrateMemoryPhase2(db);
  },
  (db) => {
    migrateMemoryPhase3(db);
  },
  (db) => {
    migrateConnectorsUnified(db);
  },
  installPlans,
  (db) => {
    const columns = db.prepare('PRAGMA table_info(run_inputs)').all();
    if (columns.length && !columns.some(column => column.name === 'timezone')) {
      db.exec('ALTER TABLE run_inputs ADD COLUMN timezone TEXT');
    }
  },
  installWatches,
  migrateIntegrity,
  (db) => {
    // Some legacy databases contain only a subset of the original tables.
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    for (const [table, columns] of [
      ['runs', 'threadId'], ['runs', 'createdAt'], ['attachments', 'inputId'],
      ['access_requests', 'runId'], ['access_requests', 'status, expiresAt'],
      ['artifacts', 'runId, createdAt'], ['deliveries', 'retryAt'], ['inbox', 'time'],
      ['tool_budget', 'runId'], ['run_inputs', 'entryId'], ['run_attempts', 'lastEntry'],
    ] as const) {
      if (tables.has(table)) db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${columns.replaceAll(', ', '_')} ON ${table}(${columns})`);
    }
  },
  MailDrafts.install,
  indexScheduleRequests,
  installFollowUps,
  db => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS reminders_recent ON reminders(time DESC, id DESC);
      CREATE INDEX IF NOT EXISTS reminders_unread ON reminders(read) WHERE read=0;
      CREATE INDEX IF NOT EXISTS watch_events_unread ON watch_events(read) WHERE read=0;
      CREATE INDEX IF NOT EXISTS follow_up_unread ON follow_up_events(read) WHERE read=0 AND sourceKey IS NOT NULL;
      CREATE INDEX IF NOT EXISTS follow_up_inbox ON follow_up_events(time DESC, id DESC) WHERE sourceKey IS NOT NULL;
      CREATE INDEX IF NOT EXISTS follow_up_pending_reviews ON follow_ups(id)
        WHERE json_extract(data,'$.status')='active' AND json_extract(data,'$.phase')='needs_review';
      CREATE INDEX IF NOT EXISTS follow_up_review ON follow_up_events(followUpId, round) WHERE kind='review';
    `);
    // Partial legacy databases can lack the inbox or scheduled runs.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'").get()) {
      db.exec(`CREATE INDEX IF NOT EXISTS inbox_recent ON inbox(time DESC, id DESC) WHERE approvalId IS NULL;
        CREATE INDEX IF NOT EXISTS inbox_unread ON inbox(read) WHERE read=0 AND approvalId IS NULL;`);
    }
    if (db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='scheduleId'").get()) {
      db.exec(`UPDATE run_inputs AS i SET timezone=json_extract(s.data,'$.timezone')
        FROM runs r JOIN schedules s ON s.id=r.scheduleId
        WHERE i.runId=r.id AND i.timezone IS NULL AND r.trigger IN ('schedule','trial')`);
    }
  },
];

export class Store {
  readonly #db: DatabaseSync;
  readonly #one;
  readonly #all;
  readonly #defaultExecutionMode: ExecutionMode;
  readonly #watchBlockListeners = new Set<(watchIds: readonly string[]) => void>();
  readonly followUps: FollowUps;
  readonly plans: Plans;
  readonly watches: Watches;
  readonly mail: MailDrafts;
  readonly memory: MemoryStore;
  readonly connectors: ConnectorStore;

  // Store owns the connection and closes it on shutdown or failed initialization.
  constructor(path: string | DatabaseSync, defaultExecutionMode: ExecutionMode = 'full') {
    this.#defaultExecutionMode = defaultExecutionMode;
    this.#db = typeof path === 'string' ? new DatabaseSync(path) : path;
    const queries = sqliteQueries(this.#db);
    this.#one = queries.one;
    this.#all = queries.all;
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.#migrate();
      this.#db.exec('PRAGMA foreign_keys = ON');
      if (this.#db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) throw new Error('SQLite foreign keys unavailable.');
      this.plans = new Plans(this.#db, (change) => this.#transaction(change));
      this.watches = new Watches(this.#db, (change) => this.#transaction(change), (eventId) => this.plans.queue(eventId),
        (id, now, input) => this.followUps.onWatch(id, now, input));
      this.followUps = new FollowUps(this.#db, change => this.#transaction(change), this.plans, this.watches);
      this.mail = new MailDrafts(this.#db, (change) => this.#transaction(change));
      this.memory = new MemoryStore(this.#db, (change) => this.#transaction(change));
      this.connectors = new ConnectorStore(
        this.#db,
        this.mail,
        this.watches,
        (change) => this.#transaction(change),
        (watchIds) => {
          for (const listener of this.#watchBlockListeners) listener(watchIds);
        },
      );
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  onWatchesBlocked(listener: (watchIds: readonly string[]) => void): () => void {
    this.#watchBlockListeners.add(listener);
    return () => { this.#watchBlockListeners.delete(listener); };
  }

  get isOpen(): boolean {
    return this.#db.isOpen;
  }

  #migrate(): void {
    const current = readUserVersion(this.#db);
    if (current > migrations.length) {
      throw new Error(`Unsupported database schema version ${current} (max supported: ${migrations.length}).`);
    }
    if (current === migrations.length) return;
    // Avoid cascading deletes while v9 moves legacy orphans to recovery tables. The migration checks all links before commit.
    if (current < 9) this.#db.exec('PRAGMA foreign_keys = OFF');
    this.#transaction(() => {
      const version = readUserVersion(this.#db);
      if (version > migrations.length) {
        throw new Error(`Unsupported database schema version ${version} (max supported: ${migrations.length}).`);
      }
      for (let index = version; index < migrations.length; index += 1) {
        const migrate = migrations[index];
        if (!migrate) continue;
        migrate(this.#db);
        this.#db.exec(`PRAGMA user_version = ${index + 1}`);
      }
    });
  }

  close(): void { this.#db.close(); }

  modelData(key: string) { return this.#one(z.object({ data: z.string() }), 'SELECT data FROM model_data WHERE key = ?', key)?.data; }
  writeModelData(key: string, data: string) {
    this.#db.prepare('INSERT INTO model_data VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data').run(key, data);
  }
  deleteModelData(key: string) { this.#db.prepare('DELETE FROM model_data WHERE key = ?').run(key); }
  modelDataKeys() { return this.#all(z.object({ key: z.string() }), 'SELECT key FROM model_data').map(({ key }) => key); }
  runModel(runId: string) {
    const row = this.#one(z.object({ data: z.string() }), 'SELECT data FROM run_models WHERE runId = ?', runId);
    return row ? executionModel.parse(JSON.parse(row.data)) : undefined;
  }
  saveRunModel(runId: string, value: z.infer<typeof executionModel>) {
    this.#db.prepare('INSERT OR IGNORE INTO run_models VALUES (?, ?)').run(runId, JSON.stringify(value));
    return required(this.runModel(runId));
  }

  getModelReasoning(id: string) {
    return this.#one(modelUpdate, 'SELECT * FROM model_settings WHERE id = ?', id)?.reasoning;
  }
  setModelReasoning(value: z.infer<typeof modelUpdate>) {
    this.#db.prepare(`INSERT INTO model_settings VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET reasoning = excluded.reasoning`).run(value.id, value.reasoning);
  }

  workspaceSnapshot(runId: string, load: () => z.infer<typeof contextSnapshot>) {
    return this.#transaction(() => {
      const existing = this.#one(z.object({ snapshot: z.string() }), 'SELECT snapshot FROM workspace_snapshots WHERE runId = ?', runId);
      if (existing) return contextSnapshot.parse(JSON.parse(existing.snapshot));
      const snapshot = contextSnapshot.parse(load());
      this.#db.prepare('INSERT INTO workspace_snapshots VALUES (?, ?)').run(runId, JSON.stringify(snapshot));
      return snapshot;
    });
  }
  getMemoryWrite(taskId: number) {
    const row = this.#one(z.object({ data: z.string() }), 'SELECT data FROM memory_writes WHERE taskId = ?', taskId);
    return row ? memoryWrite.parse(JSON.parse(row.data)) : undefined;
  }
  pendingMemoryWrites() {
    return this.#all(z.object({ data: z.string() }), "SELECT data FROM memory_writes WHERE json_extract(data, '$.state') = 'pending'")
      .map(({ data }) => memoryWrite.parse(JSON.parse(data)));
  }
  prepareMemoryWrite(input: z.input<typeof memoryWrite>) {
    this.#db.prepare('INSERT INTO memory_writes VALUES (?, ?, ?)').run(input.taskId, input.runId, JSON.stringify(memoryWrite.parse(input)));
  }
  deleteMemoryWrite(taskId: number) {
    this.#db.prepare('DELETE FROM memory_writes WHERE taskId = ?').run(taskId);
  }
  markMemoryUncertain(taskId: number) {
    this.#transaction(() => {
      const item = required(this.getMemoryWrite(taskId));
      this.#db.prepare('UPDATE memory_writes SET data = ? WHERE taskId = ?').run(JSON.stringify({ ...item, state: 'uncertain' }), taskId);
      this.#db.prepare("UPDATE tool_operations SET status = 'uncertain', replay = 'unsafe' WHERE taskId = ?").run(taskId);
    });
  }
  completeMemoryWrite(taskId: number, entryText?: string) {
    return this.#transaction(() => {
      const item = required(this.getMemoryWrite(taskId));
      const previous = this.toolReceipt(taskId);
      if (previous !== undefined) return previous;
      this.#db.prepare('UPDATE memory_writes SET data = ? WHERE taskId = ?').run(JSON.stringify({ ...item, state: 'completed' }), taskId);
      const run = this.getRun(item.runId);
      const existing = this.memory.getEntryMeta(item.entryId);
      const now = Date.now();
      this.memory.upsertEntryMeta({
        entryId: item.entryId,
        filePath: item.filePath,
        origin: 'explicit_tool',
        normalizedHash: entryText !== undefined ? normalizedMemoryHash(entryText) : existing?.normalizedHash ?? null,
        rawHash: item.contentHash,
        pinned: existing?.pinned ?? false,
        category: existing?.category ?? 'detail',
        explicitCorrection: item.action === 'update_memory' ? true : existing?.explicitCorrection ?? false,
        sourceThreadId: run?.threadId ?? existing?.sourceThreadId ?? null,
        sourceRunId: item.runId,
        sourceInputId: existing?.sourceInputId ?? null,
        forgotten: item.action === 'forget_memory',
        accessCount: existing?.accessCount ?? 0,
        lastAccessedAt: existing?.lastAccessedAt ?? null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return this.#recordToolReceipt(taskId, item.result);
    });
  }
  recordMemoryNoop(taskId: number, result: string) { return this.#transaction(() => this.#recordToolReceipt(taskId, result)); }
  forgottenMemories() {
    return this.memory.forgottenEntries().map((entry) => ({
      id: entry.id,
      sourceRunId: entry.sourceRunId ?? '',
      contentHash: entry.contentHash,
    }));
  }

  dataSummary() {
    return dataSummary.parse(this.#db.prepare(`SELECT
      (SELECT count(*) FROM threads) AS threads, (SELECT count(*) FROM runs) AS runs,
      (SELECT count(*) FROM attachments) AS attachments,
      (SELECT count(*) FROM schedules WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE scheduleId=schedules.id)) AS schedules,
      (SELECT count(*) FROM watches WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE watchId=watches.id)) AS watches,
      (SELECT count(*) FROM follow_ups) AS followUps,
      (SELECT count(*) FROM runs WHERE status IN ${active}) AS activeRuns`).get());
  }

  exportMemory() {
    return { version: 1, notes: this.#all(legacyNote.pick({ title: true, markdown: true }), 'SELECT title, markdown FROM notes ORDER BY updatedAt DESC'), preferences: this.getPreferences() };
  }

  importMemory(input: z.infer<typeof memoryImport>['memory'], key: string) {
    return this.#transaction(() => {
      const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const previous = this.#one(z.object({ digest: z.string(), preferences: sqlBoolean }), 'SELECT digest, preferences FROM memory_imports WHERE requestKey = ?', key);
      if (previous) {
        if (previous.digest !== digest) throw new HttpError(409, '此导入标识已用于另一份文件。');
        return memoryImportResult.parse(previous);
      }
      this.setPreferences(input.preferences);
      this.#db.prepare('INSERT INTO memory_imports VALUES (?, ?, 0, 1)').run(key, digest);
      return { preferences: true };
    });
  }

  *#exportRows<T>(kind: string, parser: z.ZodType<T>, sql: string) {
    for (const row of this.#db.prepare(sql).iterate()) yield { kind, value: parser.parse(row) };
  }

  *exportRecords() {
    yield* this.#exportRows('modelSetting', modelUpdate, 'SELECT * FROM model_settings ORDER BY id');
    yield { kind: 'preferences', value: this.getPreferences() };
    yield { kind: 'permissions', value: this.getPermissions() };
    yield { kind: 'executionMode', value: { mode: this.getExecutionMode() } };
    yield* this.#exportRows('thread', threadRow.transform((value) => thread.parse(value)), 'SELECT * FROM threads ORDER BY createdAt');
    yield* this.#exportRows('run', runRow.transform((value) => run.parse(value)), 'SELECT * FROM runs ORDER BY createdAt');
    yield* this.#exportRows('input', inputRow.omit({ requestKey: true, submissionId: true }), 'SELECT * FROM run_inputs ORDER BY id');
    yield* this.#exportRows('attempt', attemptRow.omit({ submissionId: true }), 'SELECT * FROM run_attempts ORDER BY id');
    yield* this.#exportRows('subagent', subagentRow, 'SELECT * FROM subagents ORDER BY createdAt');
    yield* this.#exportRows('operation', operationRow, 'SELECT * FROM tool_operations ORDER BY rowid');
    for (const item of this.listSchedules()) yield { kind: 'schedule', value: item };
    yield* this.watches.exportRecords();
    yield* this.followUps.exportRecords();
    yield* this.#exportRows('note', legacyNote, 'SELECT * FROM notes ORDER BY updatedAt');
    yield* this.#exportRows('report', artifactRow, 'SELECT * FROM artifacts ORDER BY createdAt');
    yield* this.#exportRows('source', source.extend({ runId: z.uuid() }), 'SELECT * FROM sources ORDER BY rowid');
    yield* this.#exportRows('inbox', reminderRow, reminderQuery);
    yield* this.#exportRows('occurrence', occurrence, 'SELECT * FROM occurrences WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE scheduleId=occurrences.scheduleId)');
    yield* this.#exportRows('inbox', inboxRow, 'SELECT * FROM inbox ORDER BY time');
    yield* this.#exportRows('noteApproval', legacyNoteApproval, 'SELECT * FROM approvals ORDER BY rowid');
    yield* this.#exportRows('accessRequest', accessRequest, 'SELECT * FROM access_requests ORDER BY rowid');
    for (const row of this.#db.prepare('SELECT a.*, r.threadId FROM attachments a JOIN runs r ON r.id = a.runId ORDER BY a.rowid').iterate()) {
      const item = fileRow.parse(row);
      yield { kind: 'attachment', value: { ...item, data: item.data.toString('base64') } };
    }
  }

  getExecutionMode(): ExecutionMode {
    const row = this.#one(z.object({ mode: executionMode }), 'SELECT mode FROM execution_settings WHERE id = 1');
    return row?.mode ?? this.#defaultExecutionMode;
  }
  setExecutionMode(mode: ExecutionMode) {
    this.#db.prepare('INSERT INTO execution_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET mode = excluded.mode').run(mode);
  }

  getPermissions() { return permissions.parse(this.connectors.getPermissions()); }
  getPermission(group: string) { return this.connectors.getPermission(group); }
  setPermissions(input: z.input<typeof permissions>) {
    return permissions.parse(this.connectors.setPermissions(permissions.parse(input)));
  }
  accessForTask(taskId: number) { return this.#one(accessRow, 'SELECT * FROM access_requests WHERE taskId = ?', taskId); }
  accessRequestsForRun(runId: string) { return this.#all(accessRequest, 'SELECT * FROM access_requests WHERE runId = ? ORDER BY rowid', runId); }
  hasDeniedAccess(runId: string, revision: number): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM access_requests WHERE runId = ? AND revision = ?
      AND status IN ('rejected', 'expired') LIMIT 1`).get(runId, revision));
  }
  listAccessRequests() {
    return this.#all(accessRequest, `SELECT * FROM access_requests
      WHERE status = 'pending' OR rowid IN (
        SELECT rowid FROM access_requests WHERE status != 'pending' ORDER BY rowid DESC LIMIT 200
      ) ORDER BY rowid DESC`);
  }
  createAccessRequest(input: Omit<z.infer<typeof accessRow>, 'id' | 'status' | 'signalPending'>) {
    return this.#transaction(() => {
      const existing = this.accessForTask(input.taskId);
      if (existing) return existing;
      this.#db.prepare(`INSERT INTO access_requests (id, runId, taskId, "group", tool, scope, digest, expiresAt, status, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', (SELECT revision FROM runs WHERE id = ?))`)
        .run(randomUUID(), input.runId, input.taskId, input.group, input.tool, input.scope, input.digest, input.expiresAt, input.runId);
      this.markWaiting(input.runId, true);
      return required(this.accessForTask(input.taskId));
    });
  }
  decideAccessRequest(id: string, decision: 'approved' | 'rejected', now = Date.now()) {
    const decided = this.#transaction(() => {
      this.expireApprovals(now);
      const item = required(this.#one(accessRow, 'SELECT * FROM access_requests WHERE id = ?', id));
      if (item.status === decision || (item.status === 'applied' && decision === 'approved')) return accessRequest.parse(item);
      if (item.status !== 'pending') return null;
      const parent = required(this.getRun(item.runId));
      if (parent.cancelRequested || isTerminal(parent.status)) throw new HttpError(409, '任务正在停止或已经结束。');
      if (decision === 'approved' && item.group !== 'sandbox' && item.group !== 'pdf' && this.getPermission(item.group) === 'deny') {
        throw new HttpError(403, '权限中心已禁止此操作。');
      }
      this.#db.prepare('UPDATE access_requests SET status = ?, signalPending = 1 WHERE id = ?').run(decision, id);
      return accessRequest.parse(required(this.accessForTask(item.taskId)));
    });
    if (!decided) throw new HttpError(409, '此授权已处理或已过期。');
    return decided;
  }
  markAccessApplied(taskId: number) {
    this.#db.prepare("UPDATE access_requests SET status = 'applied', signalPending = 0 WHERE taskId = ? AND status = 'approved'").run(taskId);
  }

  claimAccess(taskId: number, group: string, digest: string): boolean {
    return this.#db.prepare(`UPDATE access_requests SET status = 'applied', signalPending = 0
      WHERE taskId = ? AND "group" = ? AND digest = ? AND status = 'approved' AND expiresAt > ?`)
      .run(taskId, group, digest, Date.now()).changes === 1;
  }

  #txDepth = 0;

  #transaction<T>(change: () => T): T {
    if (this.#txDepth === 0) {
      this.#db.exec('BEGIN IMMEDIATE');
      this.#txDepth = 1;
      try {
        const result = change();
        this.#db.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
        throw error;
      } finally {
        this.#txDepth = 0;
      }
    }
    const name = `sp_${this.#txDepth}`;
    this.#db.exec(`SAVEPOINT ${name}`);
    this.#txDepth += 1;
    try {
      const result = change();
      this.#db.exec(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      if (this.#db.isTransaction) {
        this.#db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        this.#db.exec(`RELEASE SAVEPOINT ${name}`);
      }
      throw error;
    } finally {
      this.#txDepth -= 1;
    }
  }

  listThreads(includeInternal = false) { return this.#all(threadRow, `SELECT * FROM threads ${includeInternal ? '' : 'WHERE id NOT IN (SELECT childThreadId FROM subagents)'} ORDER BY pinned DESC, updatedAt DESC`).map((item) => thread.parse(item)); }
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
    return this.#transaction(() => {
      const previous = required(this.getThread(id));
      if (previous.kind === 'main' && input.archived === true) throw new HttpError(409, '主会话不能归档。');
      this.#db.prepare('UPDATE threads SET title = ?, pinned = ?, archived = ? WHERE id = ?')
        .run(input.title ?? previous.title, +(input.pinned ?? previous.pinned), +(input.archived ?? previous.archived), id);
      if (input.archived === true && !previous.archived) this.memory.accelerateThread(id);
      return thread.parse(required(this.getThread(id)));
    });
  }

  deleteThread(id: string): void {
    this.#transaction(() => {
      if (required(this.getThread(id)).kind === 'main') throw new HttpError(409, '主会话不能删除。');
      if (this.isSubagentThread(id)) throw new HttpError(409, '请从原会话管理子代理。');
      const children = this.subagentsForThread(id);
      const threadIds = [id, ...children.map((child) => child.childThreadId)];
      if (this.activeRuns().some((item) => threadIds.includes(item.threadId))) throw new HttpError(409, '请先停止这个会话及其子代理中正在执行的任务，再删除对话。');
      if (threadIds.some((threadId) => this.mail.sendingInThread(threadId))) throw new HttpError(409, '请等待邮件发送结果，再删除对话。');
      // Both databases must remain recoverable if the process stops between their commits.
      for (const threadId of threadIds) {
        const piId = required(this.getThread(threadId)).piId;
        if (piId !== null) this.#db.prepare('INSERT OR IGNORE INTO pi_deletions VALUES (?)').run(piId);
      }
      this.#db.prepare('DELETE FROM subagents WHERE parentThreadId = ?').run(id);
      for (const threadId of threadIds) this.#deleteThread(threadId);
    });
  }

  pendingPiDeletions() {
    return this.#all(z.object({ conversationId: z.number().int().positive() }), 'SELECT conversationId FROM pi_deletions ORDER BY conversationId')
      .map((item) => item.conversationId);
  }
  completePiDeletions(conversationIds: readonly number[]) {
    this.#transaction(() => {
      for (const id of conversationIds) this.#db.prepare('DELETE FROM pi_deletions WHERE conversationId = ?').run(id);
    });
  }

  #deleteThread(id: string): void {
    const runs = 'SELECT id FROM runs WHERE threadId = ?';
    this.#db.prepare(`DELETE FROM inbox WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM approvals WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM access_requests WHERE runId IN (${runs})`).run(id);
    this.mail.deleteForThread(id);
    this.#db.prepare(`DELETE FROM sources WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM artifacts WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM tool_receipts WHERE taskId IN (SELECT taskId FROM tool_budget WHERE runId IN (${runs})
      UNION SELECT taskId FROM tool_operations WHERE runId IN (${runs}))`).run(id, id);
    this.#db.prepare(`DELETE FROM tool_budget WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM workspace_snapshots WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM run_models WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM memory_writes WHERE runId IN (${runs})`).run(id);
    this.memory.invalidateThreadDistillation(id);
    this.#db.prepare(`DELETE FROM tool_operations WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM attachments WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM run_inputs WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`DELETE FROM run_attempts WHERE runId IN (${runs})`).run(id);
    this.#db.prepare(`UPDATE runs SET retryOf = NULL WHERE retryOf IN (${runs})`).run(id);
    this.#db.prepare('DELETE FROM runs WHERE threadId = ?').run(id);
    this.#db.prepare('DELETE FROM threads WHERE id = ?').run(id);
  }

  isSubagentThread(threadId: string): boolean {
    return Boolean(this.#db.prepare('SELECT 1 FROM subagents WHERE childThreadId = ?').get(threadId));
  }
  subagentForRun(runId: string) { return this.#one(subagentRow, 'SELECT s.* FROM subagents s JOIN runs r ON r.threadId = s.childThreadId WHERE r.id = ?', runId); }
  activeSubagentRunIds(): Set<string> {
    return new Set(this.#all(idRow, `SELECT r.id FROM runs r JOIN subagents s ON s.childThreadId = r.threadId
      WHERE r.status IN ${active}`).map((row) => row.id));
  }
  subagentForTask(taskId: number) { return this.#one(subagentRow, 'SELECT * FROM subagents WHERE ownerTaskId = ?', taskId); }
  pendingSubagents() { return this.#all(subagentRow, `SELECT s.* FROM subagents s JOIN runs r ON r.id = s.childRunId
    WHERE r.status IN ${active} OR s.result IS NULL OR (s.mode = 'foreground' AND s.signalSent = 0)
      OR (s.mode = 'background' AND s.deliveredEntry IS NULL AND r.status != 'cancelled') ORDER BY s.createdAt`); }
  subagentsForRun(runId: string) { return this.#all(subagentRow, 'SELECT * FROM subagents WHERE parentRunId = ? ORDER BY createdAt', runId); }
  allSubagents() { return this.#all(subagentRow, 'SELECT * FROM subagents ORDER BY createdAt'); }
  subagentsForThread(threadId: string) { return this.#all(subagentRow, 'SELECT * FROM subagents WHERE parentThreadId = ? ORDER BY createdAt', threadId); }
  childRunViews(runId: string) {
    return this.#all(subagentRow.extend({ status: run.shape.status }),
      'SELECT s.*, r.status FROM subagents s JOIN runs r ON r.id = s.childRunId WHERE s.parentRunId = ? ORDER BY s.createdAt', runId);
  }
  subagentSummary(item: StoredSubagent, status = required(this.getRun(item.childRunId)).status) {
    return subagent.parse({ ...item, status, delivered: item.deliveredEntry !== null });
  }
  createSubagent(parent: StoredRun, ownerTaskId: number, input: { title: string; task: string; mode: 'foreground' | 'background' }) {
    return this.#transaction(() => {
      const previous = this.subagentForTask(ownerTaskId);
      if (previous) return previous;
      const current = required(this.getRun(parent.id));
      const attempt = required(this.currentAttempt(current.id));
      if (this.subagentForRun(current.id)) throw new HttpError(409, '子代理不能继续创建子代理。');
      if (current.cancelRequested || isTerminal(current.status) || attempt.id !== parent.attemptId || attempt.revision !== current.revision) throw new HttpError(409, '当前任务已经改变，请重新安排子代理。');
      if (this.subagentsForRun(parent.id).length >= 3) throw new HttpError(409, '每项任务最多创建三个子代理。');
      const childThread = this.createThread(input.title);
      const childRun = this.#createRun({ threadId: childThread.id, prompt: input.task, requestKey: `subagent:${ownerTaskId}`,
        trigger: 'manual', executionMode: current.executionMode ?? this.#defaultExecutionMode }, Date.now());
      const parentModel = this.runModel(parent.id);
      if (parentModel) this.#db.prepare('INSERT INTO run_models VALUES (?, ?) ON CONFLICT(runId) DO UPDATE SET data = excluded.data')
        .run(childRun.id, JSON.stringify(parentModel));
      this.#db.prepare(`INSERT INTO subagents (id, parentRunId, parentThreadId, childRunId, childThreadId, ownerTaskId,
        parentAttemptId, parentRevision, title, mode, attachmentIds, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), parent.id, parent.threadId, childRun.id, childThread.id, ownerTaskId, attempt.id, current.revision,
          input.title, input.mode, JSON.stringify(this.fileIdsForRun(parent.id)), Date.now());
      if (input.mode === 'background') this.#recordToolReceipt(ownerTaskId, JSON.stringify({ taskId: childRun.id, mode: input.mode, title: input.title, message: '后台任务已安排。用户可以继续聊天，结果完成后会由 Halo 交付。' }));
      return required(this.subagentForTask(ownerTaskId));
    });
  }
  finishForegroundTool(parentRunId: string, taskId: number, text: string) {
    return this.#transaction(() => {
      const previous = this.toolReceipt(taskId);
      if (previous !== undefined) return previous;
      const child = required(this.subagentForTask(taskId));
      const insert = this.#db.prepare('INSERT OR IGNORE INTO sources VALUES (?, ?, ?, ?)');
      for (const source of this.sourcesForRun(child.childRunId)) insert.run(parentRunId, source.url, source.title, source.accessedAt);
      return this.#recordToolReceipt(taskId, text);
    });
  }
  completeSubagent(runId: string, result: string) {
    this.#db.prepare('UPDATE subagents SET result = COALESCE(result, ?) WHERE childRunId = ?').run(result, runId);
  }
  markSubagentSignal(taskId: number) { this.#db.prepare('UPDATE subagents SET signalSent = 1 WHERE ownerTaskId = ?').run(taskId); }
  deliverSubagent(id: string, childRunId: string, entry: number) {
    this.#transaction(() => {
      const changed = this.#db.prepare('UPDATE subagents SET deliveredEntry = ? WHERE id = ? AND childRunId = ? AND deliveredEntry IS NULL').run(entry, id, childRunId);
      if (!changed.changes) return;
      const child = required(this.#one(subagentRow, 'SELECT * FROM subagents WHERE id = ?', id));
      const item = required(this.getRun(child.childRunId));
      this.#notify(item.id, item.status === 'succeeded' ? 'result' : 'failure', Date.now());
      this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(Date.now(), child.parentThreadId);
    });
  }
  cancelForegroundChildren(parentRunId: string) {
    this.#db.prepare(`UPDATE runs SET cancelRequested = 1 WHERE status IN ${active} AND id IN
      (SELECT childRunId FROM subagents WHERE parentRunId = ? AND mode = 'foreground')`).run(parentRunId);
  }

  listRuns() {
    return this.#all(runRow, `SELECT * FROM runs
      WHERE status IN ${active} OR rowid IN (
        SELECT rowid FROM runs WHERE status NOT IN ${active} ORDER BY createdAt DESC, rowid DESC LIMIT 200
      ) ORDER BY createdAt DESC, rowid DESC`);
  }
  getRun(id: string) { return this.#one(runRow, 'SELECT * FROM runs WHERE id = ?', id); }
  fileIdsForRun(runId: string) {
    return this.#all(attachment.pick({ id: true }), 'SELECT id FROM attachments WHERE runId = ? ORDER BY rowid', runId).map((file) => file.id);
  }
  fileDigestsForInput(inputId: number) {
    return this.#all(fileRow.pick({ name: true, digest: true }), 'SELECT name, digest FROM attachments WHERE inputId = ? ORDER BY rowid', inputId);
  }
  attachmentsForInputs(ids: number[]) {
    const files = new Map<number, z.infer<typeof attachment>[]>();
    if (!ids.length) return files;
    const rows = this.#all(attachment.extend({ inputId: z.number() }), `SELECT inputId, id, name, mediaType, size
      FROM attachments WHERE inputId IN (SELECT value FROM json_each(?)) ORDER BY rowid`, JSON.stringify(ids));
    for (const { inputId, ...file } of rows) {
      const group = files.get(inputId) ?? [];
      group.push(file);
      files.set(inputId, group);
    }
    return files;
  }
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
  historyInputs(threadId: string, entryIds: number[], min: number, before?: number) {
    return this.#all(inputRow, `SELECT i.* FROM run_inputs i JOIN runs r ON r.id = i.runId
      WHERE r.threadId = ? AND (i.entryId IN (SELECT value FROM json_each(?))
        OR (i.entryId IS NULL AND i.afterEntry >= ? AND i.afterEntry < ?)) ORDER BY i.id`,
      threadId, JSON.stringify(entryIds), min, before ?? Number.MAX_SAFE_INTEGER);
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
  findIdempotentRun(draft: Pick<RunDraft, 'threadId' | 'prompt' | 'requestKey' | 'trigger' | 'retryOf' | 'scheduleId'> & {
    fileDigests?: readonly { name: string; digest: string }[] | (() => readonly { name: string; digest: string }[]);
  }): { run: StoredRun; input: StoredInput } | undefined {
    const previousInput = this.getInput(draft.requestKey);
    if (!previousInput) return undefined;
    const existing = required(this.getRun(previousInput.runId));
    const initial = previousInput.requestKey === existing.requestKey;
    const digests = typeof draft.fileDigests === 'function' ? draft.fileDigests() : (draft.fileDigests ?? []);
    if (previousInput.prompt !== draft.prompt || (draft.threadId && existing.threadId !== draft.threadId)
      || (initial ? existing.trigger !== draft.trigger || existing.retryOf !== (draft.retryOf ?? null)
        || existing.scheduleId !== (draft.scheduleId ?? null) : draft.trigger !== 'manual' || draft.retryOf !== undefined || draft.scheduleId !== undefined)
      || JSON.stringify(this.fileDigestsForInput(previousInput.id)) !== JSON.stringify(digests)) {
      throw new HttpError(409, '此提交标识已用于另一项任务。');
    }
    return { run: existing, input: previousInput };
  }
  #createRun(draft: RunDraft, now: number): StoredRun {
    const existing = this.findIdempotentRun({
      ...draft,
      fileDigests: (draft.files ?? []).map(({ name, digest }) => ({ name, digest })),
    });
    if (existing) return existing.run;
    const threadId = draft.threadId ?? this.createThread([...draft.prompt].slice(0, 42).join(''), now).id;
    required(this.getThread(threadId));
    const ongoing = this.#one(runRow, `SELECT * FROM runs WHERE threadId = ? AND status IN ${active}`, threadId);
    if (ongoing) {
      if (ongoing.cancelRequested || draft.trigger !== 'manual' || draft.retryOf || draft.scheduleId) {
        throw new HttpError(409, '这个会话的任务正在停止或无法接收新消息，请稍后再发送。');
      }
      this.#addInput(ongoing.id, draft, now);
      this.mail.cancelRun(ongoing.id);
      this.#db.prepare('UPDATE runs SET updatedAt = ? WHERE id = ?').run(now, ongoing.id);
      this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, threadId);
      return required(this.getRun(ongoing.id));
    }
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO runs
      (id, threadId, prompt, requestKey, status, trigger, createdAt, updatedAt, retryOf, scheduleId, executionMode)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`)
      .run(id, threadId, draft.prompt, draft.requestKey, draft.trigger, now, now, draft.retryOf ?? null, draft.scheduleId ?? null,
        draft.executionMode ?? this.getExecutionMode());
    this.#addInput(id, draft, now);
    const defaults = this.modelData('defaults');
    if (defaults) {
      const parsed = z.object({ chat: executionModel.shape.chat.nullable(), tools: executionModel.shape.tools }).parse(JSON.parse(defaults));
      if (parsed.chat) this.saveRunModel(id, { chat: parsed.chat, tools: parsed.tools });
    }
    this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, threadId);
    return required(this.getRun(id));
  }
  #addInput(runId: string, draft: RunDraft, now: number) {
    this.#db.prepare('INSERT INTO run_inputs (runId, requestKey, prompt, createdAt, afterEntry, timezone) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, draft.requestKey, draft.prompt, now, draft.afterEntry ?? 0, draft.timezone ?? null);
    const input = required(this.getInput(draft.requestKey));
    this.#db.prepare('UPDATE runs SET revision = ? WHERE id = ?').run(input.id, runId);
    this.#db.prepare("UPDATE runs SET status = 'queued', nextRetryAt = NULL, error = NULL WHERE id = ? AND status = 'retry_wait'").run(runId);
    for (const file of draft.files ?? []) {
      this.#db.prepare('INSERT INTO attachments (id, runId, name, mediaType, size, data, text, digest, pdfScanPages, inputId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), runId, file.name, file.mediaType, file.size, file.data, file.text, file.digest, JSON.stringify(file.pdfScanPages), input.id);
    }
  }
  createRun(draft: RunDraft, now = Date.now()) {
    return this.#transaction(() => this.#createRun(draft, now));
  }
  attemptsForRun(runId: string) { return this.#all(attemptRow, 'SELECT * FROM run_attempts WHERE runId = ? ORDER BY id', runId); }
  historyAttempts(threadId: string, min: number, max: number) {
    return this.#all(attemptRow.extend({ runStatus: run.shape.status, runRevision: run.shape.revision }),
      `SELECT a.*, r.status AS runStatus, r.revision AS runRevision FROM run_attempts a JOIN runs r ON r.id = a.runId
       WHERE r.threadId = ? AND a.afterEntry < ? AND (a.lastEntry IS NULL OR a.lastEntry >= ?) ORDER BY a.id`, threadId, max, min);
  }
  currentAttempt(runId: string) { return this.#one(attemptRow, 'SELECT a.* FROM run_attempts a JOIN runs r ON r.attemptId = a.id WHERE r.id = ?', runId); }
  isSuperseding(item: StoredRun): boolean {
    const attempt = this.currentAttempt(item.id);
    return Boolean(attempt && (attempt.revision !== item.revision || attempt.phase === 'superseding'));
  }
  createAttempt(runId: string, afterEntry: number): StoredAttempt {
    return this.#transaction(() => {
      const item = required(this.getRun(runId));
      const previous = this.currentAttempt(runId);
      const reason = !previous ? 'initial' : previous.revision === item.revision && previous.phase === 'failed' ? 'retry' : 'correction';
      this.#db.prepare("INSERT INTO run_attempts (runId, revision, phase, afterEntry, createdAt, reason) VALUES (?, ?, 'preparing', ?, ?, ?)")
        .run(runId, item.revision, afterEntry, Date.now(), reason);
      const attempt = required(this.#one(attemptRow, 'SELECT * FROM run_attempts WHERE runId = ? ORDER BY id DESC LIMIT 1', runId));
      this.#db.prepare('UPDATE runs SET attemptId = ? WHERE id = ?').run(attempt.id, runId);
      return attempt;
    });
  }
  setAttemptPhase(id: number, phase: StoredAttempt['phase'], lastEntry: number | null = null) {
    this.#db.prepare(`UPDATE run_attempts SET phase = ?, lastEntry = COALESCE(?, lastEntry),
      finishedAt = CASE WHEN ? IN ('succeeded', 'failed', 'cancelled', 'superseded') THEN COALESCE(finishedAt, ?) ELSE finishedAt END WHERE id = ?`)
      .run(phase, lastEntry, phase, Date.now(), id);
  }
  dispatchAttempt(attempt: StoredAttempt, submissionId: number) {
    this.#transaction(() => {
      this.#db.prepare("UPDATE run_attempts SET submissionId = ?, phase = 'running' WHERE id = ?").run(submissionId, attempt.id);
      this.#db.prepare(`UPDATE runs SET submissionId = ?, appliedRevision = ?, startedAt = COALESCE(startedAt, ?),
        deadlineAt = COALESCE(deadlineAt, ?) + CASE WHEN waitingSince IS NULL THEN 0 ELSE ? - waitingSince END,
        waitingSince = NULL, nextRetryAt = NULL, error = NULL,
        status = 'running', updatedAt = ? WHERE id = ? AND status IN ${active}`)
        .run(submissionId, attempt.revision, Date.now(), Date.now() + EXECUTION_BUDGET_MS, Date.now(), Date.now(), attempt.runId);
    });
  }
  scheduleRetry(item: StoredRun, attempt: StoredAttempt, code: string, error: string, lastEntry: number, now = Date.now()): boolean {
    return this.#transaction(() => {
      const current = required(this.getRun(item.id));
      const next = now + retryDelay(current.retryCount);
      if (current.cancelRequested || current.status !== 'running' || current.attemptId !== attempt.id
        || current.revision !== attempt.revision || current.retryCount >= current.maxRetries
        || (current.deadlineAt !== null && next >= current.deadlineAt)) return false;
      this.#db.prepare("UPDATE run_attempts SET phase = 'failed', lastEntry = ?, finishedAt = ?, errorCode = ?, error = ? WHERE id = ?")
        .run(lastEntry, now, code, error, attempt.id);
      this.#db.prepare(`UPDATE runs SET status = 'retry_wait', retryCount = retryCount + 1, nextRetryAt = ?,
        lastErrorCode = ?, error = ?, updatedAt = ? WHERE id = ?`).run(next, code, error, now, item.id);
      this.cancelPendingApprovals(item.id);
      return true;
    });
  }
  cancelPendingApprovals(runId: string) {
    this.#db.prepare(`UPDATE access_requests SET
      status = CASE WHEN status IN ('pending', 'approved') THEN 'cancelled' ELSE status END, signalPending = 0
      WHERE runId = ? AND (status IN ('pending', 'approved') OR signalPending = 1)`).run(runId);
  }
  retryRun(previousId: string, requestKey: string, afterEntry: number) {
    return this.#transaction(() => {
      const previous = required(this.getRun(previousId));
      const delegation = this.subagentForRun(previousId);
      if (delegation?.mode === 'foreground') throw new HttpError(409, '前台子代理请通过原任务重新执行。');
      if (delegation && delegation.childRunId !== previousId) {
        const submitted = this.getInput(requestKey);
        if (submitted?.runId === delegation.childRunId) return required(this.getRun(submitted.runId));
        throw new HttpError(409, '此子代理已经重试，请打开最新任务。');
      }
      const inputs = this.inputsForRun(previousId);
      const first = required(inputs[0]);
      const now = Date.now();
      const item = this.#createRun({ threadId: previous.threadId, prompt: first.prompt, timezone: first.timezone ?? undefined, requestKey,
        trigger: previous.trigger, scheduleId: previous.scheduleId ?? undefined, retryOf: previousId, files: this.filesForInput(first.id), afterEntry }, now);
      for (const input of inputs.slice(1)) this.#createRun({ threadId: item.threadId, prompt: input.prompt, timezone: input.timezone ?? undefined,
        requestKey: `${requestKey}:input:${input.id}`, trigger: 'manual', files: this.filesForInput(input.id), afterEntry }, now);
      if (delegation && item.id !== previousId) this.#db.prepare('UPDATE subagents SET childRunId = ?, result = NULL, deliveredEntry = NULL WHERE id = ? AND childRunId = ?')
        .run(item.id, delegation.id, previousId);
      return required(this.getRun(item.id));
    });
  }
  setFirstEntry(id: string, entry: number) {
    this.#transaction(() => {
      this.#db.prepare('UPDATE runs SET firstEntry = ? WHERE id = ? AND firstEntry IS NULL').run(entry, id);
      this.#db.prepare('UPDATE run_inputs SET entryId = ? WHERE requestKey = (SELECT requestKey FROM runs WHERE id = ?) AND entryId IS NULL').run(entry, id);
    });
  }
  markWaiting(id: string, waiting: boolean, at = Date.now()) {
    const state = waiting ? 'waiting_approval' : 'running';
    this.#db.prepare(`UPDATE runs SET status = ?, updatedAt = ?,
      deadlineAt = CASE WHEN ? = 0 AND waitingSince IS NOT NULL THEN deadlineAt + ? - waitingSince ELSE deadlineAt END,
      waitingSince = CASE WHEN ? = 1 THEN ? ELSE NULL END
      WHERE id = ? AND status IN ('running', 'waiting_approval') AND status != ?`)
      .run(state, at, Number(waiting), at, Number(waiting), at, id, state);
  }
  requestCancel(id: string, at = Date.now()) {
    return this.#transaction(() => {
      this.cancelForegroundChildren(id);
      const result = this.#db.prepare(`UPDATE runs SET cancelRequested = 1, updatedAt = ?
        WHERE id = ? AND status IN ${active} AND cancelRequested = 0`).run(at, id);
      if (result.changes) this.mail.cancelRun(id);
      return required(this.getRun(id));
    });
  }
  finishRun(item: StoredRun, state: Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'>, error: string | null, lastEntry: number | null = null, errorCode: string | null = null) {
    return this.#transaction(() => {
      const now = Date.now();
      const changed = this.#db.prepare(`UPDATE runs SET status = ?, error = ?, updatedAt = ?, lastEntry = ?,
        nextRetryAt = NULL, waitingSince = NULL, lastErrorCode = ?
        WHERE id = ? AND status IN ${active} AND revision = ? AND attemptId IS ?
          AND (cancelRequested = 0 OR ? = 'cancelled')`)
        .run(state, error, now, lastEntry, errorCode, item.id, item.revision, item.attemptId, state);
      if (!changed.changes) return false;
      this.cancelForegroundChildren(item.id);
      this.#db.prepare(`UPDATE run_attempts SET phase = ?, finishedAt = COALESCE(finishedAt, ?),
        lastEntry = COALESCE(?, lastEntry), errorCode = ?, error = ? WHERE id = ? AND phase != 'failed'`)
        .run(state, now, lastEntry, errorCode, error, item.attemptId);
      this.cancelPendingApprovals(item.id);
      this.#db.prepare('UPDATE threads SET updatedAt = ? WHERE id = ?').run(now, item.threadId);
      if (state === 'succeeded' && item.trigger === 'manual' && item.scheduleId === null && !this.subagentForRun(item.id)) {
        this.memory.enqueueCompletedRun(item.threadId, item.id, now);
      }
      if (item.trigger !== 'manual') this.#notify(item.id, state === 'succeeded' ? 'result' : 'failure', now);
      return true;
    });
  }

  listSchedules() { return this.plans.list(); }
  getSchedule(id: string) { return this.plans.publicPlan(id); }
  writeSchedule(input: ScheduleInput, id: string = randomUUID(), now = Date.now()) {
    return this.plans.create(input, { id, now });
  }
  deleteSchedule(id: string) { this.plans.delete(id); }
  enqueueDue(now: number) {
    this.plans.dispatch(now, (item, at) => this.#createRun({
      trigger: 'schedule', requestKey: `schedule:${item.id}:${at}`, prompt: item.prompt, timezone: item.timezone, scheduleId: item.id,
    }, now).id, (id, at) => this.followUps.onReminder(id, at, now));
  }
  runTimezone(run: StoredRun) {
    const input = this.#db.prepare('SELECT timezone FROM run_inputs WHERE id = ?').get(run.revision);
    return z.string().optional().parse(input?.timezone ?? undefined)
      ?? (run.scheduleId ? this.getSchedule(run.scheduleId)?.timezone : undefined)
      ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  scheduleContext(run: StoredRun) {
    // A manual retry copies the previous inputs with fresh timestamps. Only
    // follow the copied prefix, since later steering has its own time anchor.
    const inputs = this.inputsForRun(run.id);
    const index = inputs.findIndex(i => i.id === run.revision);
    let input = required(inputs[index]);
    let ancestor = run;
    while (ancestor.retryOf) {
      ancestor = required(this.getRun(ancestor.retryOf));
      const original = this.inputsForRun(ancestor.id)[index];
      if (!original) break;
      if (this.operationsForRun(ancestor.id).some(op => op.status === 'completed' &&
        ['create_schedule', 'update_schedule', 'cancel_schedule', 'snooze_reminder'].includes(op.tool))) {
        throw new HttpError(409, '原任务已修改计划，请查询现有计划后重新提出要求。');
      }
      input = original;
    }
    return input.createdAt;
  }
  scheduleTool(run: StoredRun, taskId: number, action: () => Schedule) {
    return this.#transaction(() => {
      const receipt = this.toolReceipt(taskId);
      if (receipt !== undefined) return receipt;
      const current = required(this.getRun(run.id));
      if (current.trigger !== 'manual' || current.scheduleId || this.subagentForRun(run.id)
        || current.cancelRequested || isTerminal(current.status) || current.revision !== run.revision
        || current.appliedRevision !== current.revision) throw new HttpError(409, '当前任务已改变。');
      this.scheduleContext(current);
      return this.#recordToolReceipt(taskId, JSON.stringify(action()));
    });
  }

  watchTool<T>(run: StoredRun, taskId: number, action: () => T) {
    return this.#transaction(() => {
      const receipt = this.toolReceipt(taskId);
      if (receipt !== undefined) return receipt;
      const current = required(this.getRun(run.id));
      if (current.trigger !== 'manual' || current.scheduleId || this.subagentForRun(run.id)
        || current.cancelRequested || isTerminal(current.status) || current.revision !== run.revision
        || current.appliedRevision !== current.revision) throw new HttpError(409, '当前任务已改变。');
      return this.#recordToolReceipt(taskId, JSON.stringify(action()));
    });
  }

  getPreferences() { return preferences.parse(this.#db.prepare('SELECT * FROM preferences WHERE id = 1').get()); }
  setPreferences(input: Preferences) {
    this.#db.prepare('UPDATE preferences SET language = ?, format = ?, topics = ? WHERE id = 1')
      .run(input.language, input.format, input.topics);
    return this.getPreferences();
  }

  #notify(runId: string, kind: 'result' | 'failure', at: number) {
    const event = randomUUID();
    const inserted = this.#db.prepare('INSERT OR IGNORE INTO inbox (id, runId, eventKey, kind, time) VALUES (?, ?, ?, ?, ?)')
      .run(event, runId, `${kind}:${runId}`, kind, at);
    if (inserted.changes) this.plans.queue(event);
  }
  unreadCount() {
    return required(this.#one(z.object({ total: z.int().nonnegative() }), `SELECT
      (SELECT count(*) FROM reminders WHERE read=0) +
      (SELECT count(*) FROM inbox WHERE read=0 AND approvalId IS NULL) +
      (SELECT count(*) FROM watch_events WHERE read=0) +
      (SELECT count(*) FROM follow_up_events WHERE read=0 AND sourceKey IS NOT NULL) AS total`)).total;
  }

  listInbox(snapshot?: Parameters<FollowUps['inbox']>[0]) {
    return this.inboxPage(snapshot).items;
  }

  inboxPage(snapshot?: Parameters<FollowUps['inbox']>[0], cursor?: string): InboxPage {
    const [time, boundary] = cursor?.split(':') ?? [];
    const before = time === undefined ? Number.MAX_SAFE_INTEGER : Number(time);
    if (cursor !== undefined && (!Number.isSafeInteger(before) || !id.safeParse(boundary).success || cursor !== before + ':' + boundary)) {
      throw new HttpError(400, '分页游标无效。');
    }
    // Keep actionable reviews outside the history window, even after they are read.
    const reviews = this.#all(idRow, `SELECT e.id FROM follow_ups f CROSS JOIN follow_up_events e
      ON e.followUpId=f.id AND e.round=json_extract(f.data,'$.round')
      WHERE json_extract(f.data,'$.status')='active' AND json_extract(f.data,'$.phase')='needs_review'
        AND e.kind='review' ORDER BY e.time DESC, e.id DESC`);
    const limit = 200;
    // Page the keys across all sources before loading bodies or projecting connector state.
    const keys = this.#all(idRow.extend({ time: z.int() }), `
      SELECT id,time FROM reminders WHERE (time,id)<(?,?)
      UNION ALL SELECT id,time FROM inbox WHERE approvalId IS NULL AND (time,id)<(?,?)
      UNION ALL SELECT id,observedAt AS time FROM watch_events WHERE (observedAt,id)<(?,?)
      UNION ALL SELECT id,time FROM follow_up_events WHERE sourceKey IS NOT NULL AND (time,id)<(?,?)
        AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY time DESC, id DESC LIMIT ?`,
      before, boundary ?? '', before, boundary ?? '', before, boundary ?? '', before, boundary ?? '',
      JSON.stringify(reviews.map(row => row.id)), limit + 1);
    const last = keys[limit - 1];
    const nextCursor = keys.length > limit && last ? last.time + ':' + last.id : null;
    const page = [...(cursor ? [] : reviews), ...keys.slice(0, limit)];
    const ids = page.map(row => row.id);
    const filter = ' WHERE id IN (SELECT value FROM json_each(?))';
    const rows = [
      ...this.#all(reminderRow, reminderQuery + filter, JSON.stringify(ids)),
      ...this.#all(inboxRow, 'SELECT * FROM inbox' + filter, JSON.stringify(ids)),
      ...this.watches.listInboxItems(ids), ...this.followUps.inbox(snapshot, ids),
    ];
    const byId = new Map(rows.map(item => [item.id, item]));
    return { items: page.flatMap(key => byId.get(key.id) ?? []), nextCursor, unread: this.unreadCount() };
  }
  markRead(id: string) {
    this.#transaction(() => {
      this.#db.prepare('UPDATE reminders SET read = 1 WHERE id = ?').run(id);
      this.#db.prepare('UPDATE inbox SET read = 1 WHERE id = ?').run(id);
      this.watches.markRead(id);
      this.#db.prepare('UPDATE follow_up_events SET read=1 WHERE id=?').run(id);
    });
  }
  pendingSignals(runId: string) { return this.#all(accessRow, 'SELECT * FROM access_requests WHERE runId = ? AND signalPending = 1', runId); }
  markSignalSent(id: string) {
    this.#db.prepare('UPDATE access_requests SET signalPending = 0 WHERE id = ?').run(id);
  }
  hasExpirableApprovals(now = Date.now()): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM access_requests
      WHERE status IN ('pending', 'approved') AND expiresAt <= ? LIMIT 1`).get(now));
  }
  expireApprovals(now = Date.now()) {
    if (!this.hasExpirableApprovals(now)) return;
    this.#db.prepare(`UPDATE access_requests SET status = 'expired', signalPending = 1
      WHERE status IN ('pending', 'approved') AND expiresAt <= ?`).run(now);
  }
  toolReceipt(taskId: number) {
    return this.#one(receipt, 'SELECT result FROM tool_receipts WHERE taskId = ?', taskId)?.result;
  }
  #recordToolReceipt(taskId: number, result: string) {
    this.#db.prepare('INSERT INTO tool_receipts VALUES (?, ?)').run(taskId, result);
    this.#db.prepare("UPDATE tool_operations SET status = 'completed', result = ?, updatedAt = ? WHERE taskId = ?")
      .run(result, Date.now(), taskId);
    return result;
  }
  operationsForRun(runId: string) {
    return this.#all(operation, 'SELECT * FROM tool_operations WHERE runId = ? ORDER BY rowid', runId);
  }
  operationForTask(taskId: number) {
    return this.#one(operationRow, 'SELECT * FROM tool_operations WHERE taskId = ?', taskId);
  }
  beginOperation(input: { runId: string; taskId: number; callId: string; tool: string; arguments: string; replay: 'safe' | 'unsafe' }) {
    return this.#transaction(() => {
      const existing = this.#one(operationRow, 'SELECT * FROM tool_operations WHERE taskId = ?', input.taskId);
      if (existing) {
        if (existing.runId !== input.runId || existing.callId !== input.callId || existing.tool !== input.tool || existing.arguments !== input.arguments) {
          throw new HttpError(409, '操作回执与当前调用不匹配。');
        }
        return existing;
      }
      const parent = required(this.getRun(input.runId));
      const attempt = required(this.currentAttempt(parent.id));
      const previous = this.operationsForRun(parent.id).filter((entry) => entry.revision === parent.revision);
      if (parent.cancelRequested || isTerminal(parent.status) || (attempt.phase !== 'preparing' && attempt.phase !== 'running')) {
        throw new HttpError(409, '任务当前不能执行操作。');
      }
      if (previous.some((entry) => entry.replay === 'unsafe' && (entry.status === 'started' || entry.status === 'uncertain'))) {
        throw new HttpError(409, '先前操作的执行结果不确定，请核实后手动重新发起任务。');
      }
      if (attempt.reason === 'retry' && previous.some((entry) => entry.attemptId !== attempt.id)) {
        throw new HttpError(409, '自动恢复期间不能重新执行先前的写操作。请使用 reuse_operation 读取原操作回执；需要新操作时请用户补充要求。');
      }
      const id = randomUUID();
      const now = Date.now();
      this.#db.prepare(`INSERT INTO tool_operations (id, taskId, callId, runId, attemptId, revision, tool, arguments, replay, status, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?)`)
        .run(id, input.taskId, input.callId, parent.id, attempt.id, parent.revision, input.tool, input.arguments, input.replay, now, now);
      return required(this.#one(operationRow, 'SELECT * FROM tool_operations WHERE id = ?', id));
    });
  }
  settleOperation(taskId: number, failed: boolean, uncertain = failed) {
    this.#db.prepare(`UPDATE tool_operations SET status = CASE WHEN replay = 'unsafe' AND ? = 1 AND ? = 1 THEN 'uncertain'
      WHEN ? = 1 THEN 'failed' ELSE 'completed' END, updatedAt = ?
      WHERE taskId = ? AND status = 'started'`)
      .run(Number(failed), Number(uncertain), Number(failed), Date.now(), taskId);
  }
  reuseOperation(runId: string, operationId: string) {
    const parent = required(this.getRun(runId));
    const existing = required(this.#one(operationRow, 'SELECT * FROM tool_operations WHERE id = ? AND runId = ?', operationId, runId), '找不到当前任务的操作回执。');
    if (existing.revision !== parent.revision || existing.replay !== 'safe' || existing.status !== 'completed' || existing.result === null) {
      throw new HttpError(409, '此操作没有可安全复用的结果。');
    }
    return existing.result;
  }
  reserveTool(runId: string, taskId: number): boolean {
    return this.#transaction(() => {
      const parent = this.getRun(runId);
      if (!parent || parent.cancelRequested || isTerminal(parent.status)) return false;
      if (this.#db.prepare('SELECT 1 FROM tool_budget WHERE taskId = ?').get(taskId)) return true;
      const count = this.#one(z.object({ value: z.number() }), 'SELECT count(*) AS value FROM tool_budget WHERE runId = ?', runId);
      if (count && count.value >= (this.subagentForRun(runId) ? 12 : 20)) return false;
      this.#db.prepare('INSERT INTO tool_budget VALUES (?, ?)').run(taskId, runId);
      return true;
    });
  }
  storeSources(runId: string, records: Source[]): void {
    const insert = this.#db.prepare(`INSERT INTO sources VALUES (?, ?, ?, ?)
      ON CONFLICT (runId, url) DO UPDATE SET title = excluded.title, accessedAt = excluded.accessedAt`);
    this.#transaction(() => { for (const item of records) insert.run(runId, item.url, item.title, item.accessedAt); });
  }
  sourcesForRun(runId: string) { return this.#all(source, 'SELECT * FROM sources WHERE runId = ?', runId); }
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

  proposeMail(run: StoredRun, taskId: number, sender: MailSender, content: MailContent): string {
    return this.#transaction(() => {
      const receipt = this.toolReceipt(taskId);
      if (receipt !== undefined) return receipt;
      const current = required(this.getRun(run.id));
      if (current.cancelRequested || isTerminal(current.status) || current.revision !== run.revision) {
        throw new HttpError(409, '当前任务已改变，请重新提交草稿。');
      }
      const draft = this.mail.create(run.id, run.revision, sender, content);
      return this.#recordToolReceipt(taskId, JSON.stringify({
        id: draft.id, version: draft.version, state: draft.state, message: '邮件草稿已保存，请在 Halo 收件箱或本对话审阅。草稿提交不会发送邮件。',
      }));
    });
  }
}
