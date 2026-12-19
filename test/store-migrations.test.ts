import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { Store } from '../apps/server/storage/store.ts';

function getUserVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return z.object({ user_version: z.number().int() }).parse(db.prepare('PRAGMA user_version').get()).user_version;
  } finally {
    db.close();
  }
}

test('fresh Store sets PRAGMA user_version to latest schema version', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-fresh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const store = new Store(path);
  try {
    assert.equal(store.getMainThread().kind, 'main');
    assert.deepEqual(store.mail.list(), []);
  } finally {
    store.close();
  }
  assert.equal(getUserVersion(path), 10);
});

test('reopening an already-migrated DB skips v1 migrations and preserves data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-reopen-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  const created = store.createThread('保留会话');
  store.close();

  // Replace runs_one_active_thread with an equivalent definition carrying a marker clause;
  // if v1 migrations re-ran on reopen, DROP INDEX / CREATE UNIQUE INDEX would overwrite it.
  const db = new DatabaseSync(path);
  try {
    db.exec(`DROP INDEX runs_one_active_thread;
      CREATE UNIQUE INDEX runs_one_active_thread ON runs(threadId)
      WHERE status IN ('queued', 'running', 'retry_wait', 'waiting_approval') AND id IS NOT NULL;`);
  } finally {
    db.close();
  }

  store = new Store(path);
  try {
    assert.equal(store.getThread(created.id)?.title, '保留会话');
    assert.deepEqual(store.mail.list(), []);
  } finally {
    store.close();
  }

  assert.equal(getUserVersion(path), 10);
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    const index = z.object({ sql: z.string() }).parse(
      check.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'runs_one_active_thread'").get(),
    );
    assert.match(index.sql, /AND id IS NOT NULL/);
  } finally {
    check.close();
  }
});

test('legacy user_version = 0 database upgrades to the latest version and preserves data', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const legacyThreadId = randomUUID();
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, piId INTEGER UNIQUE) STRICT');
    db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, NULL)').run(legacyThreadId, '旧版对话');
  } finally {
    db.close();
  }
  assert.equal(getUserVersion(path), 0);

  const store = new Store(path);
  try {
    assert.partialDeepStrictEqual(store.getThread(legacyThreadId), {
      id: legacyThreadId,
      title: '旧版对话',
      pinned: false,
      archived: false,
      kind: 'chat',
    });
    assert.equal(store.getMainThread().kind, 'main');
  } finally {
    store.close();
  }
  assert.equal(getUserVersion(path), 10);
});

test('v1 database migrates memory_records into memory_entries_meta and preserves tombstones', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-v1-mem-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, piId INTEGER UNIQUE, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'chat') STRICT;
      CREATE TABLE runs (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, prompt TEXT NOT NULL, requestKey TEXT NOT NULL UNIQUE, status TEXT NOT NULL, trigger TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
      CREATE TABLE memory_records (id TEXT PRIMARY KEY, sourceRunId TEXT NOT NULL, contentHash TEXT NOT NULL, forgotten INTEGER NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
      PRAGMA user_version = 1;
    `);
    const threadId = randomUUID();
    const runId = randomUUID();
    db.prepare('INSERT INTO threads (id, title, createdAt, updatedAt, piId, pinned, archived, kind) VALUES (?, ?, 1, 1, NULL, 0, 0, ?)').run(threadId, '主会话', 'main');
    db.prepare('INSERT INTO runs (id, threadId, prompt, requestKey, status, trigger, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 1, 1)').run(runId, threadId, 'hello', randomUUID(), 'succeeded', 'manual');
    db.prepare('INSERT INTO memory_records (id, sourceRunId, contentHash, forgotten, updatedAt) VALUES (?, ?, ?, 1, 12345)').run('entry-1', runId, 'a'.repeat(64));
  } finally {
    db.close();
  }
  const store = new Store(path);
  try {
    const forgotten = store.forgottenMemories();
    assert.equal(forgotten.length, 1);
    assert.equal(forgotten[0]?.id, 'entry-1');
    assert.equal(forgotten[0]?.contentHash, 'a'.repeat(64));
    assert.equal(store.memory.getEntryMeta('entry-1')?.normalizedHash, null);
  } finally {
    store.close();
  }
  assert.equal(getUserVersion(path), 10);
});

test('opening a DB with a newer PRAGMA user_version throws without mutating the database', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-future-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA user_version = 99');
  } finally {
    db.close();
  }

  assert.throws(() => new Store(path), /Unsupported database schema version 99/);
  assert.equal(getUserVersion(path), 99);
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), []);
  } finally {
    check.close();
  }
});

test('v9 quarantines orphan rows, repairs optional links and enforces foreign keys on reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-v9-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const seed = new Store(path);
  const run = seed.createRun({ prompt: 'keep', trigger: 'manual', requestKey: randomUUID() });
  seed.dispatchAttempt(seed.createAttempt(run.id, 0), 1);
  const request = seed.createAccessRequest({ runId: run.id, taskId: 1, group: 'web', tool: 'search_web',
    scope: '{}', digest: 'test', expiresAt: Date.now() + 60_000 });
  seed.decideAccessRequest(request.id, 'rejected');
  const lost = seed.createRun({ prompt: 'recoverable', trigger: 'manual', requestKey: randomUUID() });
  seed.close();

  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA foreign_keys = OFF;
      ALTER TABLE access_requests DROP COLUMN revision;
      PRAGMA user_version = 8;
      INSERT INTO connector_services (serviceId, providerId, revision, checkedAt) VALUES ('github', 'github', 'missing', 0);
      INSERT INTO memory_batch_files VALUES ('missing', 'MEMORY.md', 0, 1, '', '', '', 'recoverable');`);
    db.prepare('DELETE FROM threads WHERE id = ?').run(lost.threadId);
    db.prepare('UPDATE runs SET retryOf = ? WHERE id = ?').run(lost.id, run.id);
  } finally { db.close(); }

  for (let i = 0; i < 2; i++) {
    const store = new Store(path);
    try {
      const sql = store.plans.db;
      assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(store.getRun(run.id)?.retryOf, null);
      assert.equal(store.hasDeniedAccess(run.id, run.revision), true);
      assert.equal(store.getRun(lost.id), undefined);
      assert.equal(sql.prepare('SELECT prompt FROM orphaned_v9_run_inputs').get()?.prompt, 'recoverable');
      assert.equal(sql.prepare('SELECT afterContent FROM orphaned_v9_memory_batch_files').get()?.afterContent, 'recoverable');
      assert.equal(store.connectors.getService('github'), undefined);
      assert.throws(() => sql.prepare("INSERT INTO run_models VALUES ('missing', '{}')").run(), /FOREIGN KEY/);
      sql.exec(`INSERT INTO memory_batches VALUES ('b', 'key', '{}', 'ui', 'pending', 1, 1);
        INSERT INTO memory_batch_files VALUES ('b', 'MEMORY.md', 0, 1, '', '', '', '');
        DELETE FROM memory_batches WHERE id = 'b';`);
      assert.deepEqual(store.memory.getBatchFiles('b'), []);
    } finally { store.close(); }
  }
});

test('an unrecognized foreign key violation rolls back v9 repairs and preserves the old version', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-store-v9-rollback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  new Store(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA user_version = 8;
      PRAGMA foreign_keys = OFF;
      CREATE TABLE extra (runId TEXT REFERENCES runs(id));
      INSERT INTO extra VALUES ('missing');
      INSERT INTO run_models VALUES ('missing', '{}');`);
    assert.throws(() => new Store(path), /Unresolved foreign key violations/);
    assert.equal(getUserVersion(path), 8);
    assert.equal(db.prepare('SELECT runId FROM run_models').get()?.runId, 'missing');
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'orphaned_v9_run_models'").get(), undefined);
  } finally { db.close(); }
});
