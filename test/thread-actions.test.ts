import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { history, run, runView, subagent, thread } from '../packages/contracts/index.ts';

test('existing databases gain persistent pin, rename and archive support without losing conversations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-thread-migration-'));
  const path = join(directory, 'app.sqlite');
  const originalId = randomUUID();
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, piId INTEGER UNIQUE) STRICT');
  old.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, NULL)').run(originalId, '原有对话');
  old.close();
  let store = new Store(path);
  try {
    assert.equal(store.getThread(originalId)?.title, '原有对话');
    assert.equal(store.getThread(originalId)?.pinned, false);
    assert.equal(store.getThread(originalId)?.kind, 'chat');
    const main = store.getMainThread();
    assert.equal(main.kind, 'main');
    assert.notEqual(main.id, originalId);
    const newer = store.createThread('新对话', 2);
    assert.equal(store.listThreads().filter((item) => item.kind === 'chat')[0]?.id, newer.id);
    store.updateThread(originalId, { title: '重命名后', pinned: true, archived: true });
    assert.equal(store.listThreads()[0]?.id, originalId);
    store.close();
    store = new Store(path);
    assert.equal(store.getMainThread().id, main.id);
    assert.partialDeepStrictEqual(store.getThread(originalId), { title: '重命名后', pinned: true, archived: true });
    store.updateThread(originalId, { pinned: false, archived: false });
    assert.equal(store.listThreads().filter((item) => item.kind === 'chat')[0]?.id, newer.id);
    assert.equal(store.getThread(originalId)?.archived, false);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

type Server = Awaited<ReturnType<typeof createServer>>;
const headers = { 'x-halo-request': '1' };
async function submit(server: Server, threadId: string, prompt: string) {
  const response = await server.inject({ method: 'POST', url: `/api/threads/${threadId}/runs`, headers,
    payload: { key: randomUUID(), prompt } });
  assert.equal(response.statusCode, 202, response.body);
  return run.parse(response.json());
}
async function finished(server: Server, id: string) {
  for (let attempt = 0; attempt < 180; attempt += 1) {
    const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
    assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Task failed');
    if (view.run.status === 'succeeded') return view;
    await setTimeout(50);
  }
  throw new Error('Task did not finish');
}
function piRecords(db: DatabaseSync, ids: number[]) {
  const values = JSON.stringify(ids);
  const records = ['conversations', 'entries', 'tasks', 'submissions'].map((table) => ({ table,
    rows: db.prepare(`SELECT * FROM ${table} WHERE ${table === 'conversations' ? 'id' : 'conversation_id'} IN (SELECT value FROM json_each(?)) ORDER BY id`).all(values),
  }));
  const tasks = records.find((item) => item.table === 'tasks');
  assert.ok(tasks);
  const taskIds = z.object({ id: z.number() }).array().parse(tasks.rows).map((item) => item.id);
  const documents = db.prepare(`SELECT * FROM documents WHERE (scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?)))
    OR (scope_kind = 'task' AND owner_id IN (SELECT value FROM json_each(?))) ORDER BY id`).all(values, JSON.stringify(taskIds));
  records.push({ table: 'documents', rows: documents });
  const documentIds = z.object({ id: z.number() }).array().parse(documents).map((item) => item.id);
  records.push({ table: 'document_revisions', rows: db.prepare('SELECT * FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?)) ORDER BY document_id, seq').all(JSON.stringify(documentIds)) });
  return records;
}
function assertPiDeleted(db: DatabaseSync, records: ReturnType<typeof piRecords>) {
  for (const { table, rows } of records) {
    const column = table === 'document_revisions' ? 'document_id' : 'id';
    for (const row of rows) {
      assert.deepEqual(db.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).all(row[column] ?? null), [], table);
      if (column === 'id') assert.equal(db.prepare('SELECT 1 FROM record_ids WHERE id = ?').get(row.id ?? null), undefined);
    }
  }
}

test('conversation deletion removes parent and child Pi history, preserves main history, and stays deleted after restart', { timeout: 45_000 }, async (t) => {
  for (const mode of ['前台', '后台']) await t.test(mode, async () => {
    const root = await mkdtemp(join(tmpdir(), 'halo-pi-delete-'));
    const directory = join(root, 'data');
    const config = { dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 2, origin: undefined } satisfies Parameters<typeof createServer>[0];
    let server = await createServer(config);
    const app = new DatabaseSync(join(directory, 'app.sqlite'), { readOnly: true });
    const pi = new DatabaseSync(join(directory, 'pi.sqlite'), { readOnly: true });
    try {
      const main = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
      await finished(server, (await submit(server, main.id, '保留主会话')).id);
      const mainPiId = z.object({ piId: z.number() }).parse(app.prepare('SELECT piId FROM threads WHERE id = ?').get(main.id)).piId;
      const retained = piRecords(pi, [mainPiId]);
      assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${main.id}`, headers })).statusCode, 409);
      const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '待删除历史' } })).json());
      const parent = await submit(server, created.id, `${mode}子代理调研 SQLite PRIVATE_DELETE_MARKER`);
      assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${created.id}`, headers })).statusCode, 409);
      await finished(server, parent.id);
      const child = subagent.array().parse((await server.inject({ url: `/api/threads/${created.id}/subagents` })).json())[0];
      assert.ok(child);
      assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${child.childThreadId}`, headers })).statusCode, 409);
      const childResult = await finished(server, child.childRunId);
      const report = childResult.artifacts[0];
      assert.ok(report);
      const ids = z.object({ piId: z.number() }).array().parse(app.prepare('SELECT piId FROM threads WHERE id IN (?, ?)').all(created.id, child.childThreadId)).map((item) => item.piId);
      assert.equal(ids.length, 2);
      const deleted = piRecords(pi, ids);
      for (const { table, rows } of deleted) assert.ok(rows.length, `${table} must contain real persisted data before deletion`);
      assert.match(JSON.stringify(deleted), /PRIVATE_DELETE_MARKER/);
      const response = await server.inject({ method: 'DELETE', url: `/api/threads/${created.id}`, headers });
      assert.equal(response.statusCode, 200, response.body);
      assertPiDeleted(pi, deleted);
      for (const { rows } of piRecords(pi, ids)) assert.deepEqual(rows, []);
      assert.deepEqual(piRecords(pi, [mainPiId]), retained);
      assert.deepEqual(app.prepare('SELECT * FROM pi_deletions').all(), []);
      await server.close();
      server = await createServer(config);
      assertPiDeleted(pi, deleted);
      assert.equal((await server.inject({ url: `/api/threads/${created.id}/messages` })).statusCode, 404);
      assert.deepEqual(piRecords(pi, [mainPiId]), retained);
      await finished(server, (await submit(server, main.id, '删除后继续对话')).id);
      assert.ok(history.parse((await server.inject({ url: `/api/threads/${main.id}/messages` })).json()).items.length);
      assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
    } finally {
      await server.close();
      app.close(); pi.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test('failed Pi cleanup rolls back, returns failure and resumes the persisted deletion after restart', { timeout: 15_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-pi-delete-recovery-'));
  const directory = join(root, 'data');
  const config = { dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  let server = await createServer(config);
  const app = new DatabaseSync(join(directory, 'app.sqlite'), { readOnly: true });
  const pi = new DatabaseSync(join(directory, 'pi.sqlite'));
  try {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '中断清理' } })).json());
    await finished(server, (await submit(server, created.id, 'PRIVATE_RECOVERY_MARKER')).id);
    const piId = z.object({ piId: z.number() }).parse(app.prepare('SELECT piId FROM threads WHERE id = ?').get(created.id)).piId;
    const original = piRecords(pi, [piId]);
    pi.exec("CREATE TRIGGER fail_history_cleanup BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'fixture cleanup failure'); END");
    const response = await server.inject({ method: 'DELETE', url: `/api/threads/${created.id}`, headers });
    assert.equal(response.statusCode, 503, response.body);
    assert.match(response.body, /尚未清理完成/);
    assert.equal(app.prepare('SELECT 1 FROM threads WHERE id = ?').get(created.id), undefined);
    assert.deepEqual(z.object({ conversationId: z.number() }).array().parse(app.prepare('SELECT conversationId FROM pi_deletions').all()), [{ conversationId: piId }]);
    assert.deepEqual(piRecords(pi, [piId]), original, 'a failed cleanup must leave no partial deletes');
    await server.close();
    pi.exec('DROP TRIGGER fail_history_cleanup');
    server = await createServer(config);
    assertPiDeleted(pi, original);
    assert.deepEqual(app.prepare('SELECT * FROM pi_deletions').all(), []);
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);

    const next = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '清理回执重试' } })).json());
    await finished(server, (await submit(server, next.id, 'PRIVATE_ACK_MARKER')).id);
    const nextPiId = z.object({ piId: z.number() }).parse(app.prepare('SELECT piId FROM threads WHERE id = ?').get(next.id)).piId;
    const nextRecords = piRecords(pi, [nextPiId]);
    const acknowledgment = t.mock.method(Store.prototype, 'completePiDeletions', () => { throw new Error('Fixture lost acknowledgment'); });
    assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${next.id}`, headers })).statusCode, 503);
    assertPiDeleted(pi, nextRecords);
    acknowledgment.mock.restore();
    for (let attempt = 0; attempt < 100 && app.prepare('SELECT 1 FROM pi_deletions').get(); attempt += 1) await setTimeout(30);
    assert.deepEqual(app.prepare('SELECT * FROM pi_deletions').all(), [], 'cleanup must be safe to repeat after its Pi transaction committed');
    await server.close();
    server = await createServer(config);
    assertPiDeleted(pi, nextRecords);
  } finally {
    await server.close();
    app.close(); pi.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('deleting a completed conversation clears related records and rejects active work', () => {
  const store = new Store(':memory:');
  try {
    const created = store.createThread('待删除');
    const item = store.createRun({ threadId: created.id, prompt: '调研', requestKey: randomUUID(), trigger: 'trial' });
    assert.throws(() => store.deleteThread(created.id), /请先停止/);
    assert.ok(store.getThread(created.id));
    store.reserveTool(item.id, 1);
    store.storeSources(item.id, [{ title: 'SQLite', url: 'https://sqlite.org/wal.html', accessedAt: Date.now() }]);
    store.createReport({ taskId: 1, runId: item.id, title: '报告', markdown: '调研正文', urls: ['https://sqlite.org/wal.html'] });
    const report = store.artifactsForRun(item.id)[0];
    assert.ok(report);
    store.finishRun(item, 'succeeded', null);
    const retry = store.createRun({ threadId: created.id, prompt: '重试', requestKey: randomUUID(), trigger: 'manual', retryOf: item.id });
    store.finishRun(retry, 'succeeded', null);
    assert.ok(store.listInbox().length);
    store.deleteThread(created.id);
    assert.equal(store.getThread(created.id), undefined);
    assert.deepEqual(store.listRuns(), []);
    assert.deepEqual(store.listInbox(), []);
    assert.equal(store.getArtifact(report.id), undefined);
    assert.equal(store.findSource(item.id, 'https://sqlite.org/wal.html'), undefined);
    assert.equal(store.toolReceipt(1), undefined);
    assert.throws(() => store.createRun({ threadId: created.id, prompt: '旧链接', requestKey: randomUUID(), trigger: 'manual' }), /找不到/);
  } finally { store.close(); }
});

test('conversation action APIs validate updates, enforce request protections and retain state after reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-thread-api-'));
  const config = { dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  let server = await createServer(config);
  const headers = { 'x-halo-request': '1' };
  try {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '测试对话' } })).json());
    const url = `/api/threads/${created.id}`;
    assert.equal((await server.inject({ method: 'PATCH', url, payload: { pinned: true } })).statusCode, 403);
    for (const payload of [{}, { title: ' ' }, { pinned: 'yes' }, { unknown: true }]) {
      assert.equal((await server.inject({ method: 'PATCH', url, headers, payload })).statusCode, 400);
    }
    const changed = await server.inject({ method: 'PATCH', url, headers, payload: { title: ' 新标题 ', pinned: true, archived: true } });
    assert.equal(changed.statusCode, 200);
    assert.partialDeepStrictEqual(thread.parse(changed.json()), { title: '新标题', pinned: true, archived: true });
    await server.close();
    server = await createServer(config);
    const persisted = thread.array().parse((await server.inject({ url: '/api/threads' })).json());
    assert.partialDeepStrictEqual(persisted[0], { title: '新标题', pinned: true, archived: true });
    assert.equal((await server.inject({ method: 'DELETE', url })).statusCode, 403);
    assert.equal((await server.inject({ method: 'DELETE', url, headers })).statusCode, 200);
    const remaining = thread.array().parse((await server.inject({ url: '/api/threads' })).json());
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.kind, 'main');
    assert.equal((await server.inject({ url: `${url}/messages` })).statusCode, 404);
    assert.equal((await server.inject({ method: 'POST', url: `${url}/runs`, headers, payload: { key: randomUUID(), prompt: '已删除对话' } })).statusCode, 404);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('deleting a conversation removes its mail drafts and blocks threads with queued drafts', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-thread-mail-delete-'));
  const directory = join(root, 'data');
  const config = { dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  const server = await createServer(config);
  const appPath = join(directory, 'app.sqlite');
  const app = new DatabaseSync(appPath, { readOnly: true });
  const countDrafts = () => z.object({ count: z.number() }).parse(app.prepare('SELECT count(*) AS count FROM mail_drafts').get()).count;
  const sender = { from: 'owner@example.com', account: 'google-subject', grant: randomUUID() };
  const content = { to: ['person@example.com'], subject: '跟进', body: '请确认。' };
  try {
    const deletable = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '含草稿待删除' } })).json());
    const finishedRun = await finished(server, (await submit(server, deletable.id, '准备草稿')).id);

    const store = new Store(appPath);
    try {
      const pending = store.mail.create(finishedRun.run.id, 1, sender, content);
      const rejected = store.mail.create(finishedRun.run.id, 2, sender, content);
      store.mail.decide(rejected.id, rejected.version, 'reject');
      const stale = store.mail.create(finishedRun.run.id, 3, sender, content);
      store.mail.decide(stale.id, stale.version, 'approve');
      store.mail.failBeforeSend(stale, 'stale', '授权已失效');
      const submitted = store.mail.create(finishedRun.run.id, 4, sender, content);
      store.mail.decide(submitted.id, submitted.version, 'approve');
      assert.ok(store.mail.claim(submitted));
      store.mail.settle(submitted, { state: 'submitted', id: 'msg-1', threadId: 'gmail-1' });
      assert.equal(store.mail.get(pending.id)?.state, 'pending');
    } finally {
      store.close();
    }
    assert.equal(countDrafts(), 4);

    const removed = await server.inject({ method: 'DELETE', url: `/api/threads/${deletable.id}`, headers });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(countDrafts(), 0);
    assert.equal(app.prepare('SELECT 1 FROM threads WHERE id = ?').get(deletable.id), undefined);

    const blocked = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '含待发送邮件' } })).json());
    const blockedRun = await finished(server, (await submit(server, blocked.id, '准备待发送邮件')).id);
    let queuedId = '';
    const storeForQueued = new Store(appPath);
    try {
      const draft = storeForQueued.mail.create(blockedRun.run.id, 1, sender, content);
      const approved = storeForQueued.mail.decide(draft.id, draft.version, 'approve', randomUUID());
      assert.equal(approved.state, 'queued');
      queuedId = approved.id;
    } finally {
      storeForQueued.close();
    }

    const rejectedDelete = await server.inject({ method: 'DELETE', url: `/api/threads/${blocked.id}`, headers });
    assert.equal(rejectedDelete.statusCode, 409, rejectedDelete.body);
    assert.ok(app.prepare('SELECT 1 FROM threads WHERE id = ?').get(blocked.id));
    assert.equal(countDrafts(), 1);
    assert.deepEqual(z.object({ id: z.string(), state: z.string() }).parse(app.prepare('SELECT id, state FROM mail_drafts WHERE id = ?').get(queuedId)), { id: queuedId, state: 'queued' });
  } finally {
    await server.close();
    app.close();
    await rm(root, { recursive: true, force: true });
  }
});
