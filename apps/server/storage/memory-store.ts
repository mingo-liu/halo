import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { memoryCategory, memoryFilePath, memoryOrigin, memoryRevision, memoryRevisionAction, memoryRevisionSource } from '../../../packages/contracts/workspace.ts';
import type { MemoryCategory, MemoryFilePath, MemoryOrigin, MemoryRevision } from '../../../packages/contracts/workspace.ts';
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
    });
  }

  clearThreadFromRevisions(threadId: string) {
    // Keep committed memories and minimal provenance; do not delete tombstones.
    void required;
    void threadId;
  }
}
