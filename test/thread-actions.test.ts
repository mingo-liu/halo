import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { thread } from '../packages/contracts/index.ts';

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

test('deleting a completed conversation clears related records, preserves saved notes and rejects active work', () => {
  const store = new Store(':memory:');
  try {
    const created = store.createThread('待删除');
    const item = store.createRun({ threadId: created.id, prompt: '调研', requestKey: randomUUID(), trigger: 'trial' });
    assert.throws(() => store.deleteThread(created.id), /请先停止/);
    assert.ok(store.getThread(created.id));
    store.reserveTool(item.id, 1);
    store.storeSources(item.id, [{ title: 'SQLite', url: 'https://sqlite.org/wal.html', accessedAt: Date.now() }]);
    store.createReport({ taskId: 1, runId: item.id, title: '报告', markdown: '保留这份笔记', urls: ['https://sqlite.org/wal.html'] });
    const report = store.artifactsForRun(item.id)[0];
    assert.ok(report);
    const note = store.saveNote(report.id);
    const approval = store.createApproval({ runId: item.id, taskId: 2, note, after: '新内容', digest: 'fixture', expiresAt: Date.now() + 60_000 });
    store.finishRun(item, 'succeeded', null);
    const retry = store.createRun({ threadId: created.id, prompt: '重试', requestKey: randomUUID(), trigger: 'manual', retryOf: item.id });
    store.finishRun(retry, 'succeeded', null);
    assert.ok(store.listInbox().length);
    store.deleteThread(created.id);
    assert.equal(store.getThread(created.id), undefined);
    assert.deepEqual(store.listRuns(), []);
    assert.deepEqual(store.listInbox(), []);
    assert.equal(store.getApproval(approval.id), undefined);
    assert.equal(store.getArtifact(report.id), undefined);
    assert.equal(store.findSource(item.id, 'https://sqlite.org/wal.html'), undefined);
    assert.equal(store.toolReceipt(1), undefined);
    assert.equal(store.getNote(note.id)?.markdown, '保留这份笔记');
    assert.throws(() => store.createRun({ threadId: created.id, prompt: '旧链接', requestKey: randomUUID(), trigger: 'manual' }), /找不到/);
  } finally { store.close(); }
});

test('conversation action APIs validate updates, enforce request protections and retain state after reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-thread-api-'));
  const config = { dataDir: directory, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined, model: 'faux-1' } satisfies Parameters<typeof createServer>[0];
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
    await rm(directory, { recursive: true, force: true });
  }
});
