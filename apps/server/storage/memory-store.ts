import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import {
  memoryCategory,
  memoryDistillJobState,
  memoryDistillJobSummary,
  memoryFilePath,
  memoryOrigin,
  memoryRevision,
  memoryRevisionAction,
  memoryRevisionSource,
  memorySettings,
} from '../../../packages/contracts/workspace.ts';
import type {
  MemoryCategory,
  MemoryDistillJobSummary,
  MemoryFilePath,
  MemoryOrigin,
  MemoryRevision,
  MemorySettings,
} from '../../../packages/contracts/workspace.ts';
import { required } from '../errors.ts';

const sqlBoolean = z.union([z.literal(0), z.literal(1)]).transform(Boolean);

export const memoryEntryMetaRow = z.object({
  entryId: z.string(),
  filePath: memoryFilePath,
  origin: memoryOrigin,
  normalizedHash: z.string().nullable(),
  rawHash: z.string(),
  pinned: sqlBoolean,
  category: memoryCategory,
  explicitCorrection: sqlBoolean,
  sourceThreadId: z.string().nullable(),
  sourceRunId: z.string().nullable(),
  sourceInputId: z.number().int().nullable(),
  forgotten: sqlBoolean,
  accessCount: z.number().int().nonnegative(),
  lastAccessedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryEntryMeta = z.infer<typeof memoryEntryMetaRow>;

export const memoryBatchState = z.enum(['pending', 'completed', 'uncertain', 'failed']);
export const memoryBatchRow = z.object({
  id: z.string(),
  operationKey: z.string(),
  plan: z.string(),
  source: memoryRevisionSource,
  state: memoryBatchState,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryBatch = z.infer<typeof memoryBatchRow>;

export const memoryBatchFileRow = z.object({
  batchId: z.string(),
  filePath: z.string(),
  beforeExists: sqlBoolean,
  afterExists: sqlBoolean,
  beforeHash: z.string(),
  afterHash: z.string(),
  beforeContent: z.string(),
  afterContent: z.string(),
});
export type MemoryBatchFile = z.infer<typeof memoryBatchFileRow>;

export const storedRevisionRow = memoryRevision.extend({
  beforeExists: sqlBoolean,
  afterExists: sqlBoolean,
  beforeMetadata: z.string(),
  afterMetadata: z.string(),
  beforeEntryText: z.string().nullable(),
  afterEntryText: z.string().nullable(),
  beforeContent: z.string(),
  afterContent: z.string(),
});
export type StoredMemoryRevision = z.infer<typeof storedRevisionRow>;

const memoryFileRow = z.object({ filePath: z.string(), contentHash: z.string(), updatedAt: z.number() });
const ftsHitRow = z.object({
  entryId: z.string(),
  filePath: memoryFilePath,
  topic: z.string(),
  content: z.string(),
  score: z.number(),
});

export const memoryEvidenceRow = z.object({
  entryId: z.string(),
  sourceThreadId: z.string(),
  sourceRunId: z.string(),
  sourceInputId: z.number().int().positive(),
  spanStart: z.number().int().nonnegative(),
  spanEnd: z.number().int().positive(),
  spanHash: z.string(),
});
export type MemoryEvidence = z.infer<typeof memoryEvidenceRow>;

export const memoryDistillEventRow = z.object({
  seq: z.number().int().positive(),
  threadId: z.string(),
  runId: z.string(),
  createdAt: z.number(),
});
export type MemoryDistillEvent = z.infer<typeof memoryDistillEventRow>;

export const memoryDistillQueueRow = z.object({
  threadId: z.string(),
  targetSeq: z.number().int().positive(),
  firstQueuedAt: z.number(),
  generation: z.number().int().positive(),
  runAfter: z.number(),
  reason: z.enum(['idle', 'thread_switch', 'retry', 'parked']),
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  updatedAt: z.number(),
});
export type MemoryDistillQueueItem = z.infer<typeof memoryDistillQueueRow>;

export const memoryDistillCursorRow = z.object({
  threadId: z.string(),
  processedSeq: z.number().int().nonnegative(),
  updatedAt: z.number(),
});

export const memoryDistillJobRow = z.object({
  id: z.string(),
  threadId: z.string(),
  generation: z.number().int().positive(),
  fromSeq: z.number().int().nonnegative(),
  targetSeq: z.number().int().positive(),
  actions: z.string().nullable(),
  state: memoryDistillJobState,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryDistillJob = z.infer<typeof memoryDistillJobRow>;

export const MEMORY_IDLE_DEBOUNCE_MS = 5 * 60_000;
export const MEMORY_MAX_WAIT_MS = 30 * 60_000;
export const MEMORY_SWITCH_ACCELERATE_MS = 30_000;

export function normalizeMemoryText(text: string): string {
  return text.normalize('NFC').trim().replaceAll(/\s+/g, ' ');
}

export function normalizedMemoryHash(text: string): string {
  return createHash('sha256').update(normalizeMemoryText(text)).digest('hex');
}

export function escapeFtsPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

export function escapeLikePattern(term: string): string {
  return `%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
}

export const MEMORY_RETENTION_BATCHES = 100;
export const MEMORY_COMPLETED_BATCH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function migrateMemoryPhase1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_files (
      filePath TEXT PRIMARY KEY,
      contentHash TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5(
      entryId UNINDEXED,
      filePath UNINDEXED,
      topic,
      content,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS memory_entries_meta (
      entryId TEXT PRIMARY KEY,
      filePath TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('manual', 'explicit_tool', 'auto_distill')),
      normalizedHash TEXT,
      rawHash TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT 'detail' CHECK (category IN ('core', 'preference', 'rule', 'detail')),
      explicitCorrection INTEGER NOT NULL DEFAULT 0,
      sourceThreadId TEXT,
      sourceRunId TEXT,
      sourceInputId INTEGER,
      forgotten INTEGER NOT NULL DEFAULT 0,
      accessCount INTEGER NOT NULL DEFAULT 0,
      lastAccessedAt INTEGER,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_entries_meta_norm ON memory_entries_meta(normalizedHash);
    CREATE INDEX IF NOT EXISTS memory_entries_meta_source ON memory_entries_meta(sourceThreadId, sourceRunId);

    CREATE TABLE IF NOT EXISTS memory_batches (
      id TEXT PRIMARY KEY,
      operationKey TEXT NOT NULL UNIQUE,
      plan TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('tool', 'auto_distill', 'consolidation', 'ui', 'revert')),
      state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'uncertain', 'failed')),
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS memory_batch_files (
      batchId TEXT NOT NULL REFERENCES memory_batches(id) ON DELETE CASCADE,
      filePath TEXT NOT NULL,
      beforeExists INTEGER NOT NULL,
      afterExists INTEGER NOT NULL,
      beforeHash TEXT NOT NULL,
      afterHash TEXT NOT NULL,
      beforeContent TEXT NOT NULL,
      afterContent TEXT NOT NULL,
      PRIMARY KEY (batchId, filePath)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS memory_revisions (
      id TEXT PRIMARY KEY,
      batchId TEXT NOT NULL,
      filePath TEXT NOT NULL,
      entryId TEXT,
      action TEXT NOT NULL CHECK (action IN ('remember', 'update_memory', 'forget_memory', 'replace_file', 'consolidate', 'revert')),
      source TEXT NOT NULL CHECK (source IN ('tool', 'auto_distill', 'consolidation', 'ui', 'revert')),
      runId TEXT,
      threadId TEXT,
      summary TEXT NOT NULL,
      beforeExists INTEGER NOT NULL,
      afterExists INTEGER NOT NULL,
      beforeHash TEXT NOT NULL,
      afterHash TEXT NOT NULL,
      beforeMetadata TEXT NOT NULL,
      afterMetadata TEXT NOT NULL,
      beforeEntryText TEXT,
      afterEntryText TEXT,
      beforeContent TEXT NOT NULL,
      afterContent TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      revertedAt INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_revisions_recent ON memory_revisions(createdAt DESC);
    CREATE INDEX IF NOT EXISTS memory_revisions_batch ON memory_revisions(batchId);
  `);

  const hasLegacyRecords = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_records'").get());
  if (hasLegacyRecords) {
    const legacyCount = z.object({ value: z.number() }).parse(db.prepare('SELECT count(*) AS value FROM memory_records').get()).value;
    db.exec(`
      INSERT OR IGNORE INTO memory_entries_meta (
        entryId, filePath, origin, normalizedHash, rawHash, pinned, category, explicitCorrection,
        sourceThreadId, sourceRunId, sourceInputId, forgotten, accessCount, lastAccessedAt, createdAt, updatedAt
      )
      SELECT
        id, 'MEMORY.md', 'explicit_tool', NULL, contentHash, 0, 'detail', 0,
        (SELECT threadId FROM runs WHERE runs.id = memory_records.sourceRunId),
        sourceRunId, NULL, forgotten, 0, NULL, updatedAt, updatedAt
      FROM memory_records;
    `);
    const migratedCount = z.object({ value: z.number() }).parse(
      db.prepare('SELECT count(*) AS value FROM memory_entries_meta WHERE entryId IN (SELECT id FROM memory_records)').get(),
    ).value;
    if (migratedCount < legacyCount) {
      throw new Error(`Memory metadata migration count mismatch: expected at least ${legacyCount}, got ${migratedCount}.`);
    }
    db.exec('DROP TABLE memory_records;');
  }
}

export function migrateMemoryPhase2(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      autoDistillEnabled INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 1,
      updatedAt INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO memory_settings (id, autoDistillEnabled, generation, updatedAt) VALUES (1, 0, 1, 0);

    CREATE TABLE IF NOT EXISTS memory_evidence (
      entryId TEXT NOT NULL,
      sourceThreadId TEXT NOT NULL,
      sourceRunId TEXT NOT NULL,
      sourceInputId INTEGER NOT NULL,
      spanStart INTEGER NOT NULL,
      spanEnd INTEGER NOT NULL CHECK (spanStart >= 0 AND spanEnd > spanStart),
      spanHash TEXT NOT NULL,
      PRIMARY KEY (entryId, sourceThreadId, sourceRunId, sourceInputId, spanStart, spanEnd)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_evidence_entry ON memory_evidence(entryId);

    CREATE TABLE IF NOT EXISTS memory_suppressed_sources (
      sourceThreadId TEXT NOT NULL,
      sourceRunId TEXT NOT NULL,
      sourceInputId INTEGER NOT NULL,
      spanStart INTEGER NOT NULL,
      spanEnd INTEGER NOT NULL,
      normalizedHash TEXT NOT NULL,
      reason TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (sourceThreadId, sourceRunId, sourceInputId, spanStart, spanEnd, normalizedHash)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_suppressed_input ON memory_suppressed_sources(sourceThreadId, sourceRunId, sourceInputId);

    CREATE TABLE IF NOT EXISTS memory_distill_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      threadId TEXT NOT NULL,
      runId TEXT NOT NULL UNIQUE,
      createdAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_distill_events_thread ON memory_distill_events(threadId, seq);

    CREATE TABLE IF NOT EXISTS memory_distill_queue (
      threadId TEXT PRIMARY KEY,
      targetSeq INTEGER NOT NULL,
      firstQueuedAt INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      runAfter INTEGER NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('idle', 'thread_switch', 'retry', 'parked')),
      attempts INTEGER NOT NULL DEFAULT 0,
      lastError TEXT,
      updatedAt INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_distill_queue_due ON memory_distill_queue(runAfter);

    CREATE TABLE IF NOT EXISTS memory_distill_cursors (
      threadId TEXT PRIMARY KEY,
      processedSeq INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS memory_distill_jobs (
      id TEXT PRIMARY KEY,
      threadId TEXT NOT NULL,
      generation INTEGER NOT NULL,
      fromSeq INTEGER NOT NULL,
      targetSeq INTEGER NOT NULL CHECK (targetSeq > fromSeq),
      actions TEXT,
      state TEXT NOT NULL CHECK (state IN ('extracting','planned','completed','cancelled','parked')),
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS memory_distill_interval
      ON memory_distill_jobs(threadId, generation, fromSeq, targetSeq) WHERE state != 'cancelled';
    CREATE UNIQUE INDEX IF NOT EXISTS memory_distill_active
      ON memory_distill_jobs(threadId) WHERE state IN ('extracting','planned','parked');
  `);
}

export function migrateMemoryPhase3(db: DatabaseSync): void {
  const columns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(memory_settings)').all());
  if (!columns.some((col) => col.name === 'lastConsolidatedAt')) {
    db.exec('ALTER TABLE memory_settings ADD COLUMN lastConsolidatedAt INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.some((col) => col.name === 'lastConsolidatedHash')) {
    db.exec("ALTER TABLE memory_settings ADD COLUMN lastConsolidatedHash TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.some((col) => col.name === 'autoWritesSinceConsolidation')) {
    db.exec('ALTER TABLE memory_settings ADD COLUMN autoWritesSinceConsolidation INTEGER NOT NULL DEFAULT 0');
  }
}

export class MemoryStore {
  readonly #db: DatabaseSync;
  readonly #tx: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, transaction: <T>(fn: () => T) => T) {
    this.#db = db;
    this.#tx = transaction;
  }

  transaction<T>(fn: () => T): T {
    return this.#tx(fn);
  }

  #one<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T | undefined {
    const row = this.#db.prepare(sql).get(...bindings);
    return row === undefined ? undefined : parser.parse(row);
  }

  #all<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T[] {
    return parser.array().parse(this.#db.prepare(sql).all(...bindings));
  }

  listIndexedFiles() {
    return this.#all(memoryFileRow, 'SELECT filePath, contentHash, updatedAt FROM memory_files ORDER BY filePath');
  }

  getIndexedFile(filePath: string) {
    return this.#one(memoryFileRow, 'SELECT filePath, contentHash, updatedAt FROM memory_files WHERE filePath = ?', filePath);
  }

  replaceFileIndex(filePath: MemoryFilePath, contentHash: string, topic: string, entries: readonly { id: string; text: string }[], now = Date.now()) {
    this.#tx(() => {
      this.#db.prepare('DELETE FROM memory_search_fts WHERE filePath = ?').run(filePath);
      const insert = this.#db.prepare('INSERT INTO memory_search_fts (entryId, filePath, topic, content) VALUES (?, ?, ?, ?)');
      for (const entry of entries) {
        insert.run(entry.id, filePath, topic, entry.text);
      }
      this.#db.prepare(`INSERT INTO memory_files (filePath, contentHash, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(filePath) DO UPDATE SET contentHash = excluded.contentHash, updatedAt = excluded.updatedAt`)
        .run(filePath, contentHash, now);
    });
  }

  removeFileIndex(filePath: string) {
    this.#tx(() => {
      this.#db.prepare('DELETE FROM memory_search_fts WHERE filePath = ?').run(filePath);
      this.#db.prepare('DELETE FROM memory_files WHERE filePath = ?').run(filePath);
    });
  }

  listEntriesMeta(filePath?: MemoryFilePath): MemoryEntryMeta[] {
    if (filePath) {
      return this.#all(memoryEntryMetaRow, 'SELECT * FROM memory_entries_meta WHERE filePath = ? ORDER BY updatedAt DESC', filePath);
    }
    return this.#all(memoryEntryMetaRow, 'SELECT * FROM memory_entries_meta ORDER BY updatedAt DESC');
  }

  getEntryMeta(entryId: string): MemoryEntryMeta | undefined {
    return this.#one(memoryEntryMetaRow, 'SELECT * FROM memory_entries_meta WHERE entryId = ?', entryId);
  }

  upsertEntryMeta(input: {
    entryId: string;
    filePath: MemoryFilePath;
    origin: MemoryOrigin;
    normalizedHash: string | null;
    rawHash: string;
    pinned?: boolean;
    category?: MemoryCategory;
    explicitCorrection?: boolean;
    sourceThreadId?: string | null;
    sourceRunId?: string | null;
    sourceInputId?: number | null;
    forgotten?: boolean;
    accessCount?: number;
    lastAccessedAt?: number | null;
    createdAt?: number;
    updatedAt?: number;
  }) {
    const now = input.updatedAt ?? Date.now();
    const createdAt = input.createdAt ?? now;
    this.#db.prepare(`INSERT INTO memory_entries_meta (
      entryId, filePath, origin, normalizedHash, rawHash, pinned, category, explicitCorrection,
      sourceThreadId, sourceRunId, sourceInputId, forgotten, accessCount, lastAccessedAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entryId) DO UPDATE SET
      filePath = excluded.filePath,
      origin = excluded.origin,
      normalizedHash = excluded.normalizedHash,
      rawHash = excluded.rawHash,
      pinned = excluded.pinned,
      category = excluded.category,
      explicitCorrection = excluded.explicitCorrection,
      sourceThreadId = excluded.sourceThreadId,
      sourceRunId = excluded.sourceRunId,
      sourceInputId = excluded.sourceInputId,
      forgotten = excluded.forgotten,
      accessCount = excluded.accessCount,
      lastAccessedAt = excluded.lastAccessedAt,
      updatedAt = excluded.updatedAt`)
      .run(
        input.entryId,
        input.filePath,
        input.origin,
        input.normalizedHash,
        input.rawHash,
        Number(input.pinned ?? false),
        input.category ?? 'detail',
        Number(input.explicitCorrection ?? false),
        input.sourceThreadId ?? null,
        input.sourceRunId ?? null,
        input.sourceInputId ?? null,
        Number(input.forgotten ?? false),
        input.accessCount ?? 0,
        input.lastAccessedAt ?? null,
        createdAt,
        now,
      );
  }

  deleteEntryMeta(entryId: string) {
    this.#db.prepare('DELETE FROM memory_entries_meta WHERE entryId = ?').run(entryId);
  }

  forgottenEntries() {
    return this.#all(
      z.object({ id: z.string(), sourceRunId: z.string().nullable(), contentHash: z.string(), normalizedHash: z.string().nullable() }),
      'SELECT entryId AS id, sourceRunId, rawHash AS contentHash, normalizedHash FROM memory_entries_meta WHERE forgotten = 1',
    );
  }

  isForgottenText(rawHash: string, normalizedHash: string): boolean {
    return Boolean(this.#db.prepare(
      'SELECT 1 FROM memory_entries_meta WHERE forgotten = 1 AND (rawHash = ? OR normalizedHash = ?) LIMIT 1',
    ).get(rawHash, normalizedHash));
  }

  recordAccess(entryIds: readonly string[], now = Date.now()) {
    if (!entryIds.length) return;
    this.#tx(() => {
      const stmt = this.#db.prepare('UPDATE memory_entries_meta SET accessCount = accessCount + 1, lastAccessedAt = ? WHERE entryId = ?');
      for (const id of entryIds) stmt.run(now, id);
    });
  }

  searchFts(query: string, options: { topic?: string; limit?: number } = {}): {
    entryId: string; filePath: MemoryFilePath; topic: string; content: string;
  }[] {
    const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))];
    if (!terms.length) return [];
    const limit = Math.max(1, Math.min(options.limit ?? 5, 10));
    const ftsTerms = terms.filter((term) => [...term].length >= 3);
    const shortTerms = terms.filter((term) => [...term].length < 3);

    if (terms.length > 1 && ftsTerms.length > 0) {
      const conditions = ['memory_search_fts MATCH ?'];
      const bindings: SQLInputValue[] = [ftsTerms.map(escapeFtsPhrase).join(' AND ')];
      for (const term of shortTerms) {
        const pattern = escapeLikePattern(term);
        conditions.push("(lower(content) LIKE lower(?) ESCAPE '\\' OR lower(topic) LIKE lower(?) ESCAPE '\\')");
        bindings.push(pattern, pattern);
      }
      if (options.topic) {
        conditions.push('topic = ?');
        bindings.push(options.topic);
      }
      bindings.push(limit * 4);
      const jointRows = this.#all(
        ftsHitRow,
        `SELECT entryId, filePath, topic, content, bm25(memory_search_fts) AS score
         FROM memory_search_fts
         WHERE ${conditions.join(' AND ')}
         ORDER BY score ASC, entryId ASC
         LIMIT ?`,
        ...bindings,
      );
      if (jointRows.length > 0) {
        const deduped = new Map<string, { entryId: string; filePath: MemoryFilePath; topic: string; content: string }>();
        for (const row of jointRows) {
          if (!deduped.has(row.entryId)) {
            deduped.set(row.entryId, { entryId: row.entryId, filePath: row.filePath, topic: row.topic, content: row.content });
            if (deduped.size >= limit) break;
          }
        }
        return [...deduped.values()];
      }
    }

    const scored = new Map<string, { entryId: string; filePath: MemoryFilePath; topic: string; content: string; hits: number; rank: number }>();

    for (const term of terms) {
      const charLength = [...term].length;
      const rows = charLength >= 3
        ? this.#all(
          ftsHitRow,
          `SELECT entryId, filePath, topic, content, bm25(memory_search_fts) AS score
           FROM memory_search_fts
           WHERE memory_search_fts MATCH ?${options.topic ? ' AND topic = ?' : ''}
           ORDER BY score LIMIT ?`,
          ...(options.topic ? [escapeFtsPhrase(term), options.topic, limit * 4] : [escapeFtsPhrase(term), limit * 4]),
        )
        : this.#all(
          ftsHitRow,
          `SELECT entryId, filePath, topic, content, 0.0 AS score
           FROM memory_search_fts
           WHERE (lower(content) LIKE lower(?) ESCAPE '\\' OR lower(topic) LIKE lower(?) ESCAPE '\\')${options.topic ? ' AND topic = ?' : ''}
           LIMIT ?`,
          ...(options.topic
            ? [escapeLikePattern(term), escapeLikePattern(term), options.topic, limit * 4]
            : [escapeLikePattern(term), escapeLikePattern(term), limit * 4]),
        );

      for (const row of rows) {
        const existing = scored.get(row.entryId);
        if (existing) {
          existing.hits += 1;
          existing.rank += row.score;
        } else {
          scored.set(row.entryId, { entryId: row.entryId, filePath: row.filePath, topic: row.topic, content: row.content, hits: 1, rank: row.score });
        }
      }
    }

    const allTermsMatched = [...scored.values()].filter((item) => item.hits === terms.length);
    const candidates = allTermsMatched.length > 0 ? allTermsMatched : [...scored.values()];
    candidates.sort((a, b) => b.hits - a.hits || a.rank - b.rank || a.entryId.localeCompare(b.entryId));
    return candidates.slice(0, limit).map(({ entryId, filePath, topic, content }) => ({ entryId, filePath, topic, content }));
  }

  getBatch(id: string): MemoryBatch | undefined {
    return this.#one(memoryBatchRow, 'SELECT * FROM memory_batches WHERE id = ?', id);
  }

  getBatchByKey(operationKey: string): MemoryBatch | undefined {
    return this.#one(memoryBatchRow, 'SELECT * FROM memory_batches WHERE operationKey = ?', operationKey);
  }

  getBatchFiles(batchId: string): MemoryBatchFile[] {
    return this.#all(memoryBatchFileRow, 'SELECT * FROM memory_batch_files WHERE batchId = ? ORDER BY filePath', batchId);
  }

  pendingBatches(): MemoryBatch[] {
    return this.#all(memoryBatchRow, "SELECT * FROM memory_batches WHERE state = 'pending' ORDER BY createdAt ASC");
  }

  uncertainBatches(): MemoryBatch[] {
    return this.#all(memoryBatchRow, "SELECT * FROM memory_batches WHERE state = 'uncertain' ORDER BY createdAt ASC");
  }

  uncertainFilePaths(): Set<string> {
    const rows = this.#all(
      z.object({ filePath: z.string() }),
      "SELECT DISTINCT f.filePath FROM memory_batch_files f JOIN memory_batches b ON b.id = f.batchId WHERE b.state = 'uncertain'",
    );
    return new Set(rows.map((row) => row.filePath));
  }

  createPendingBatch(input: {
    id: string;
    operationKey: string;
    plan: string;
    source: z.infer<typeof memoryRevisionSource>;
    files: {
      filePath: string;
      beforeExists: boolean;
      afterExists: boolean;
      beforeHash: string;
      afterHash: string;
      beforeContent: string;
      afterContent: string;
    }[];
    now?: number;
  }) {
    const now = input.now ?? Date.now();
    this.#tx(() => {
      this.#db.prepare(`INSERT INTO memory_batches (id, operationKey, plan, source, state, createdAt, updatedAt)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)`)
        .run(input.id, input.operationKey, input.plan, input.source, now, now);
      const insertFile = this.#db.prepare(`INSERT INTO memory_batch_files (
        batchId, filePath, beforeExists, afterExists, beforeHash, afterHash, beforeContent, afterContent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const file of input.files) {
        insertFile.run(
          input.id, file.filePath, Number(file.beforeExists), Number(file.afterExists),
          file.beforeHash, file.afterHash, file.beforeContent, file.afterContent,
        );
      }
    });
  }

  setBatchState(id: string, state: z.infer<typeof memoryBatchState>, now = Date.now()) {
    this.#db.prepare('UPDATE memory_batches SET state = ?, updatedAt = ? WHERE id = ?').run(state, now, id);
  }

  insertRevision(input: {
    id: string;
    batchId: string;
    filePath: MemoryFilePath;
    entryId: string | null;
    action: z.infer<typeof memoryRevisionAction>;
    source: z.infer<typeof memoryRevisionSource>;
    runId: string | null;
    threadId: string | null;
    summary: string;
    beforeExists: boolean;
    afterExists: boolean;
    beforeHash: string;
    afterHash: string;
    beforeMetadata: string;
    afterMetadata: string;
    beforeEntryText: string | null;
    afterEntryText: string | null;
    beforeContent: string;
    afterContent: string;
    createdAt?: number;
  }) {
    const createdAt = input.createdAt ?? Date.now();
    this.#db.prepare(`INSERT INTO memory_revisions (
      id, batchId, filePath, entryId, action, source, runId, threadId, summary,
      beforeExists, afterExists, beforeHash, afterHash, beforeMetadata, afterMetadata,
      beforeEntryText, afterEntryText, beforeContent, afterContent, createdAt, revertedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(
        input.id, input.batchId, input.filePath, input.entryId, input.action, input.source,
        input.runId, input.threadId, input.summary,
        Number(input.beforeExists), Number(input.afterExists),
        input.beforeHash, input.afterHash, input.beforeMetadata, input.afterMetadata,
        input.beforeEntryText, input.afterEntryText, input.beforeContent, input.afterContent,
        createdAt,
      );
  }

  listRevisions(limit = 50): MemoryRevision[] {
    return this.#all(
      memoryRevision,
      `SELECT id, batchId, filePath, entryId, action, source, runId, threadId, summary,
        beforeHash, afterHash, createdAt, revertedAt
       FROM memory_revisions ORDER BY createdAt DESC, rowid DESC LIMIT ?`,
      limit,
    );
  }

  getRevision(id: string): StoredMemoryRevision | undefined {
    return this.#one(storedRevisionRow, 'SELECT * FROM memory_revisions WHERE id = ?', id);
  }

  getRevisionsByBatch(batchId: string): StoredMemoryRevision[] {
    return this.#all(storedRevisionRow, 'SELECT * FROM memory_revisions WHERE batchId = ? ORDER BY rowid ASC', batchId);
  }

  markRevisionReverted(id: string, at = Date.now()) {
    this.#db.prepare('UPDATE memory_revisions SET revertedAt = ? WHERE id = ? AND revertedAt IS NULL').run(at, id);
  }

  markBatchReverted(batchId: string, at = Date.now()) {
    this.#db.prepare('UPDATE memory_revisions SET revertedAt = ? WHERE batchId = ? AND revertedAt IS NULL').run(at, batchId);
  }

  pruneRetention(now = Date.now()) {
    this.#tx(() => {
      // Keep the latest 100 complete revision batches, pruning whole batches only.
      this.#db.prepare(`DELETE FROM memory_revisions WHERE batchId NOT IN (
        SELECT batchId FROM (
          SELECT batchId, MAX(createdAt) AS latest FROM memory_revisions GROUP BY batchId ORDER BY latest DESC LIMIT ?
        )
      )`).run(MEMORY_RETENTION_BATCHES);
      // Prune completed/failed batch journals older than 7 days. Never delete pending/uncertain journals.
      const cutoff = now - MEMORY_COMPLETED_BATCH_RETENTION_MS;
      this.#db.prepare(`DELETE FROM memory_batch_files WHERE batchId IN (
        SELECT id FROM memory_batches WHERE state IN ('completed', 'failed') AND updatedAt < ?
      )`).run(cutoff);
      this.#db.prepare(`DELETE FROM memory_batches WHERE state IN ('completed', 'failed') AND updatedAt < ?`).run(cutoff);
      // Prune completed/cancelled distill jobs older than 7 days and consumed events through each thread's cursor.
      this.#db.prepare(`DELETE FROM memory_distill_jobs WHERE state IN ('completed', 'cancelled') AND updatedAt < ?`).run(cutoff);
      this.#db.prepare(`DELETE FROM memory_distill_events WHERE EXISTS (
        SELECT 1 FROM memory_distill_cursors c
        WHERE c.threadId = memory_distill_events.threadId AND memory_distill_events.seq <= c.processedSeq
          AND memory_distill_events.seq NOT IN (SELECT seq FROM memory_distill_events e
            WHERE e.threadId = c.threadId AND e.seq <= c.processedSeq ORDER BY seq DESC LIMIT 2)
      )`).run();
    });
  }

  getSettings(): MemorySettings {
    const row = this.#one(
      z.object({ autoDistillEnabled: sqlBoolean, generation: z.number().int().positive() }),
      'SELECT autoDistillEnabled, generation FROM memory_settings WHERE id = 1',
    );
    return memorySettings.parse(row ?? { autoDistillEnabled: false, generation: 1 });
  }

  setAutoDistillEnabled(enabled: boolean, now = Date.now()): MemorySettings {
    return this.#tx(() => {
      const current = this.getSettings();
      if (current.autoDistillEnabled === enabled) return current;
      const nextGeneration = current.generation + 1;
      this.#db.prepare('UPDATE memory_settings SET autoDistillEnabled = ?, generation = ?, updatedAt = ? WHERE id = 1')
        .run(Number(enabled), nextGeneration, now);
      if (!enabled) {
        // Invalidate outstanding jobs, redact cancelled payloads, clear queue and unconsumed events.
        this.#db.prepare("UPDATE memory_distill_jobs SET state = 'cancelled', actions = NULL, updatedAt = ? WHERE state IN ('extracting', 'planned', 'parked')")
          .run(now);
        this.#db.prepare('DELETE FROM memory_distill_queue').run();
        this.#db.prepare('DELETE FROM memory_distill_events').run();
      }
      return memorySettings.parse({ autoDistillEnabled: enabled, generation: nextGeneration });
    });
  }

  enqueueCompletedRun(
    threadId: string,
    runId: string,
    now = Date.now(),
    options: { debounceMs?: number; maxWaitMs?: number } = {},
  ): number | null {
    const debounceMs = options.debounceMs ?? MEMORY_IDLE_DEBOUNCE_MS;
    const maxWaitMs = options.maxWaitMs ?? MEMORY_MAX_WAIT_MS;
    return this.#tx(() => {
      const settings = this.getSettings();
      if (!settings.autoDistillEnabled) return null;
      const inserted = this.#db.prepare('INSERT OR IGNORE INTO memory_distill_events (threadId, runId, createdAt) VALUES (?, ?, ?)')
        .run(threadId, runId, now);
      if (!inserted.changes) {
        const existing = this.#one(z.object({ seq: z.number().int().positive() }), 'SELECT seq FROM memory_distill_events WHERE runId = ?', runId);
        return existing?.seq ?? null;
      }
      const seq = Number(inserted.lastInsertRowid);
      const existingQueue = this.getDistillQueueItem(threadId);
      if (!existingQueue) {
        this.#db.prepare(`INSERT INTO memory_distill_queue (
          threadId, targetSeq, firstQueuedAt, generation, runAfter, reason, attempts, lastError, updatedAt
        ) VALUES (?, ?, ?, ?, ?, 'idle', 0, NULL, ?)`)
          .run(threadId, seq, now, settings.generation, now + debounceMs, now);
      } else {
        const nextTarget = Math.max(existingQueue.targetSeq, seq);
        if (existingQueue.reason === 'parked') {
          // Never reset a parked job's retry count or unpark it on new arrivals.
          this.#db.prepare('UPDATE memory_distill_queue SET targetSeq = ?, updatedAt = ? WHERE threadId = ?')
            .run(nextTarget, now, threadId);
        } else {
          const nextRunAfter = Math.min(now + debounceMs, existingQueue.firstQueuedAt + maxWaitMs);
          this.#db.prepare(`UPDATE memory_distill_queue
            SET targetSeq = ?, generation = ?, runAfter = ?, reason = CASE WHEN reason = 'retry' THEN 'retry' ELSE 'idle' END, updatedAt = ?
            WHERE threadId = ?`)
            .run(nextTarget, settings.generation, nextRunAfter, now, threadId);
        }
      }
      return seq;
    });
  }

  accelerateThread(threadId: string, now = Date.now(), accelerateMs = MEMORY_SWITCH_ACCELERATE_MS): void {
    this.#tx(() => {
      const row = this.getDistillQueueItem(threadId);
      if (!row || row.reason !== 'idle') return;
      const target = Math.min(row.runAfter, now + accelerateMs);
      if (target < row.runAfter) {
        this.#db.prepare("UPDATE memory_distill_queue SET runAfter = ?, reason = 'thread_switch', updatedAt = ? WHERE threadId = ? AND reason = 'idle'")
          .run(target, now, threadId);
      }
    });
  }

  invalidateThreadDistillation(threadId: string, now = Date.now()): void {
    this.#tx(() => {
      this.#db.prepare("UPDATE memory_distill_jobs SET state = 'cancelled', actions = NULL, updatedAt = ? WHERE threadId = ? AND state IN ('extracting', 'planned', 'parked')")
        .run(now, threadId);
      this.#db.prepare('DELETE FROM memory_distill_queue WHERE threadId = ?').run(threadId);
      this.#db.prepare('DELETE FROM memory_distill_events WHERE threadId = ?').run(threadId);
      this.#db.prepare('DELETE FROM memory_distill_cursors WHERE threadId = ?').run(threadId);
    });
  }

  getDistillQueueItem(threadId: string): MemoryDistillQueueItem | undefined {
    return this.#one(memoryDistillQueueRow, 'SELECT * FROM memory_distill_queue WHERE threadId = ?', threadId);
  }

  nextDueDistillQueueItem(now = Date.now()): MemoryDistillQueueItem | undefined {
    return this.#one(
      memoryDistillQueueRow,
      "SELECT * FROM memory_distill_queue WHERE reason != 'parked' AND runAfter <= ? ORDER BY runAfter ASC, firstQueuedAt ASC LIMIT 1",
      now,
    );
  }

  getDistillCursor(threadId: string): number {
    return this.#one(memoryDistillCursorRow, 'SELECT * FROM memory_distill_cursors WHERE threadId = ?', threadId)?.processedSeq ?? 0;
  }

  listDistillEvents(threadId: string, afterSeq: number, throughSeq: number): MemoryDistillEvent[] {
    return this.#all(
      memoryDistillEventRow,
      'SELECT * FROM memory_distill_events WHERE threadId = ? AND seq > ? AND seq <= ? ORDER BY seq ASC',
      threadId, afterSeq, throughSeq,
    );
  }

  referenceEvents(threadId: string, throughSeq: number): MemoryDistillEvent[] {
    return this.#all(memoryDistillEventRow,
      'SELECT * FROM memory_distill_events WHERE threadId = ? AND seq <= ? ORDER BY seq DESC LIMIT 2',
      threadId, throughSeq).reverse();
  }

  oldestUnprocessedEventTime(threadId: string, afterSeq: number): number | undefined {
    return this.#one(
      z.object({ createdAt: z.number() }),
      'SELECT createdAt FROM memory_distill_events WHERE threadId = ? AND seq > ? ORDER BY seq ASC LIMIT 1',
      threadId, afterSeq,
    )?.createdAt;
  }

  getActiveDistillJob(threadId: string): MemoryDistillJob | undefined {
    return this.#one(
      memoryDistillJobRow,
      "SELECT * FROM memory_distill_jobs WHERE threadId = ? AND state IN ('extracting', 'planned', 'parked') LIMIT 1",
      threadId,
    );
  }

  getDistillJob(id: string): MemoryDistillJob | undefined {
    return this.#one(memoryDistillJobRow, 'SELECT * FROM memory_distill_jobs WHERE id = ?', id);
  }

  listDistillJobs(limit = 30): MemoryDistillJobSummary[] {
    return this.#all(
      memoryDistillJobSummary,
      `SELECT j.id, j.threadId, j.generation, j.fromSeq, j.targetSeq, j.state,
        COALESCE(q.attempts, 0) AS attempts, q.lastError, j.createdAt, j.updatedAt
       FROM memory_distill_jobs j
       LEFT JOIN memory_distill_queue q ON q.threadId = j.threadId AND q.generation = j.generation
         AND j.state IN ('extracting', 'planned', 'parked')
       WHERE j.state IN ('extracting', 'planned', 'parked') OR j.rowid IN (
         SELECT rowid FROM memory_distill_jobs ORDER BY updatedAt DESC LIMIT ?
       )
       ORDER BY CASE WHEN j.state = 'parked' THEN 0 WHEN j.state IN ('extracting', 'planned') THEN 1 ELSE 2 END, j.updatedAt DESC
       LIMIT ?`,
      limit, limit,
    );
  }

  createDistillJob(input: { id: string; threadId: string; generation: number; fromSeq: number; targetSeq: number; now?: number }): MemoryDistillJob {
    const now = input.now ?? Date.now();
    this.#db.prepare(`INSERT INTO memory_distill_jobs (id, threadId, generation, fromSeq, targetSeq, actions, state, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, NULL, 'extracting', ?, ?)`)
      .run(input.id, input.threadId, input.generation, input.fromSeq, input.targetSeq, now, now);
    return required(this.getDistillJob(input.id));
  }

  saveDistillJobPlan(id: string, actionsJson: string, now = Date.now()): void {
    this.#db.prepare("UPDATE memory_distill_jobs SET actions = ?, state = 'planned', updatedAt = ? WHERE id = ? AND state = 'extracting'")
      .run(actionsJson, now, id);
  }

  scheduleDistillRetry(threadId: string, attempts: number, nextRunAfter: number, lastError: string, now = Date.now()): void {
    this.#db.prepare("UPDATE memory_distill_queue SET attempts = ?, runAfter = ?, reason = 'retry', lastError = ?, updatedAt = ? WHERE threadId = ?")
      .run(attempts, nextRunAfter, lastError.slice(0, 400), now, threadId);
  }

  parkDistillJob(jobId: string, threadId: string, attempts: number, lastError: string, now = Date.now()): void {
    this.#tx(() => {
      this.#db.prepare("UPDATE memory_distill_jobs SET state = 'parked', updatedAt = ? WHERE id = ? AND state IN ('extracting', 'planned')")
        .run(now, jobId);
      this.#db.prepare("UPDATE memory_distill_queue SET attempts = ?, reason = 'parked', lastError = ?, updatedAt = ? WHERE threadId = ?")
        .run(attempts, lastError.slice(0, 400), now, threadId);
    });
  }

  skipParkedDistillJob(jobId: string): boolean {
    return this.#tx(() => {
      const job = this.getDistillJob(jobId);
      if (job?.state !== 'parked' || this.uncertainFilePaths().size ||
        this.pendingBatches().length || this.getDistillQueueItem(job.threadId)?.generation !== job.generation) return false;
      if (!this.completeDistillJob({ ...job, jobId, hasBudgetRemainder: true }, 'skip')) return false;
      this.#db.prepare("UPDATE memory_distill_jobs SET state = 'cancelled', actions = NULL WHERE id = ?").run(jobId);
      // Skipped content must not be used as reference context later.
      this.#db.prepare('DELETE FROM memory_distill_events WHERE threadId = ? AND seq > ? AND seq <= ?')
        .run(job.threadId, job.fromSeq, job.targetSeq);
      return true;
    });
  }

  retryParkedDistillJob(jobId: string, now = Date.now()): MemoryDistillJob {
    return this.#tx(() => {
      const job = required(this.getDistillJob(jobId), '找不到这个记忆提炼任务。');
      if (job.state !== 'parked') throw new Error('只能重试已暂停的记忆提炼任务。');
      const settings = this.getSettings();
      if (!settings.autoDistillEnabled || settings.generation !== job.generation) {
        throw new Error('自动提炼设置已变更，此任务已失效。');
      }
      const nextState = job.actions !== null ? 'planned' : 'extracting';
      this.#db.prepare('UPDATE memory_distill_jobs SET state = ?, updatedAt = ? WHERE id = ?')
        .run(nextState, now, job.id);
      const existingQueue = this.getDistillQueueItem(job.threadId);
      if (existingQueue) {
        this.#db.prepare("UPDATE memory_distill_queue SET attempts = 0, runAfter = ?, reason = 'retry', lastError = NULL, updatedAt = ? WHERE threadId = ?")
          .run(now, now, job.threadId);
      } else {
        this.#db.prepare(`INSERT INTO memory_distill_queue (
          threadId, targetSeq, firstQueuedAt, generation, runAfter, reason, attempts, lastError, updatedAt
        ) VALUES (?, ?, ?, ?, ?, 'retry', 0, NULL, ?)`)
          .run(job.threadId, job.targetSeq, now, job.generation, now, now);
      }
      return required(this.getDistillJob(job.id));
    });
  }

  completeDistillJob(input: {
    jobId: string;
    threadId: string;
    generation: number;
    fromSeq: number;
    targetSeq: number;
    hasBudgetRemainder: boolean;
    debounceMs?: number;
    maxWaitMs?: number;
    now?: number;
  }, mode: 'complete' | 'skip' = 'complete'): boolean {
    const now = input.now ?? Date.now();
    const debounceMs = input.debounceMs ?? MEMORY_IDLE_DEBOUNCE_MS;
    const maxWaitMs = input.maxWaitMs ?? MEMORY_MAX_WAIT_MS;
    return this.#tx(() => {
      const settings = this.getSettings();
      if (!settings.autoDistillEnabled || settings.generation !== input.generation) return false;
      const job = this.getDistillJob(input.jobId);
      if (!job) return false;
      if (mode === 'skip' ? job.state !== 'parked' : job.state !== 'planned' && job.state !== 'extracting') return false;
      const currentCursor = this.getDistillCursor(input.threadId);
      if (currentCursor !== input.fromSeq) return false;

      this.#db.prepare("UPDATE memory_distill_jobs SET state = 'completed', updatedAt = ? WHERE id = ?").run(now, input.jobId);
      this.#db.prepare(`INSERT INTO memory_distill_cursors (threadId, processedSeq, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(threadId) DO UPDATE SET processedSeq = excluded.processedSeq, updatedAt = excluded.updatedAt`)
        .run(input.threadId, input.targetSeq, now);

      const deleted = this.#db.prepare('DELETE FROM memory_distill_queue WHERE threadId = ? AND generation = ? AND targetSeq <= ?')
        .run(input.threadId, input.generation, input.targetSeq);
      if (!deleted.changes) {
        const remaining = this.getDistillQueueItem(input.threadId);
        if (remaining && remaining.generation === input.generation && remaining.targetSeq > input.targetSeq) {
          const oldest = this.oldestUnprocessedEventTime(input.threadId, input.targetSeq) ?? now;
          const nextRunAfter = input.hasBudgetRemainder ? now : Math.min(now + debounceMs, oldest + maxWaitMs);
          this.#db.prepare(`UPDATE memory_distill_queue
            SET firstQueuedAt = ?, runAfter = ?, reason = 'idle', attempts = 0, lastError = NULL, updatedAt = ?
            WHERE threadId = ?`)
            .run(oldest, nextRunAfter, now, input.threadId);
        }
      }
      return true;
    });
  }

  addEvidence(input: MemoryEvidence): void {
    this.#db.prepare(`INSERT OR IGNORE INTO memory_evidence (
      entryId, sourceThreadId, sourceRunId, sourceInputId, spanStart, spanEnd, spanHash
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(input.entryId, input.sourceThreadId, input.sourceRunId, input.sourceInputId, input.spanStart, input.spanEnd, input.spanHash);
  }

  listEvidence(entryId: string): MemoryEvidence[] {
    return this.#all(memoryEvidenceRow, 'SELECT * FROM memory_evidence WHERE entryId = ? ORDER BY sourceInputId ASC, spanStart ASC', entryId);
  }

  countDistinctEvidenceRuns(entryId: string): number {
    return z.object({ value: z.number() }).parse(
      this.#db.prepare('SELECT count(DISTINCT sourceRunId) AS value FROM memory_evidence WHERE entryId = ?').get(entryId),
    ).value;
  }

  clearEvidenceForEntry(entryId: string): void {
    this.#db.prepare('DELETE FROM memory_evidence WHERE entryId = ?').run(entryId);
  }

  suppressEntryEvidence(entryId: string, normalizedHash: string, reason: string, now = Date.now()): void {
    this.#tx(() => {
      const rows = this.listEvidence(entryId);
      const insert = this.#db.prepare(`INSERT OR IGNORE INTO memory_suppressed_sources (
        sourceThreadId, sourceRunId, sourceInputId, spanStart, spanEnd, normalizedHash, reason, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const row of rows) {
        insert.run(row.sourceThreadId, row.sourceRunId, row.sourceInputId, row.spanStart, row.spanEnd, normalizedHash, reason, now);
      }
    });
  }

  isSpanSuppressed(sourceThreadId: string, sourceRunId: string, sourceInputId: number, spanStart: number, spanEnd: number): boolean {
    return Boolean(this.#db.prepare(`SELECT 1 FROM memory_suppressed_sources
      WHERE sourceThreadId = ? AND sourceRunId = ? AND sourceInputId = ?
        AND spanStart < ? AND spanEnd > ? LIMIT 1`)
      .get(sourceThreadId, sourceRunId, sourceInputId, spanEnd, spanStart));
  }

  clearThreadFromRevisions(threadId: string) {
    void required;
    void threadId;
  }

  getConsolidationState(): { lastConsolidatedAt: number; lastConsolidatedHash: string; autoWritesSinceConsolidation: number } {
    return this.#one(
      z.object({
        lastConsolidatedAt: z.number(),
        lastConsolidatedHash: z.string(),
        autoWritesSinceConsolidation: z.number().int().nonnegative(),
      }),
      'SELECT lastConsolidatedAt, lastConsolidatedHash, autoWritesSinceConsolidation FROM memory_settings WHERE id = 1',
    ) ?? { lastConsolidatedAt: 0, lastConsolidatedHash: '', autoWritesSinceConsolidation: 0 };
  }

  incrementAutoWrites(count = 1): void {
    this.#db.prepare('UPDATE memory_settings SET autoWritesSinceConsolidation = autoWritesSinceConsolidation + ? WHERE id = 1').run(count);
  }

  recordConsolidationPass(hotHash: string, now = Date.now()): void {
    this.#db.prepare('UPDATE memory_settings SET lastConsolidatedAt = ?, lastConsolidatedHash = ?, autoWritesSinceConsolidation = 0 WHERE id = 1')
      .run(now, hotHash);
  }

  setEntryPinned(entryId: string, pinned: boolean, now = Date.now()): boolean {
    return this.#db.prepare('UPDATE memory_entries_meta SET pinned = ?, updatedAt = ? WHERE entryId = ? AND forgotten = 0')
      .run(Number(pinned), now, entryId).changes === 1;
  }

  coldPromotionCandidates(minAccessCount = 3, limit = 5): MemoryEntryMeta[] {
    return this.#all(
      memoryEntryMetaRow,
      "SELECT * FROM memory_entries_meta WHERE filePath != 'MEMORY.md' AND forgotten = 0 AND accessCount >= ? ORDER BY accessCount DESC, lastAccessedAt DESC LIMIT ?",
      minAccessCount, limit,
    );
  }
}
