import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { dataSummary, memoryArchive, memoryImportResult } from '../packages/contracts/data.ts';
import { connectorView, permissions, run, runView, thread } from '../packages/contracts/index.ts';
import { createServer } from '../apps/server/http.ts';
import { AgentRuntime } from '../apps/server/agent/runtime.ts';
import { Store } from '../apps/server/storage/store.ts';

const headers = { 'x-halo-request': '1' };
const memory = { version: 1, notes: [{ title: '导入的笔记', markdown: 'PRIVATE_MEMORY_MARKER' }], preferences: { language: 'English', format: '列表', topics: '数据库' } };
async function workspace(origin?: string) {
  const root = await mkdtemp(join(tmpdir(), 'halo-data-'));
  const directory = join(root, 'data');
  const config = { dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin } satisfies Parameters<typeof createServer>[0];
  return { root, directory, config, server: await createServer(config) };
}
type Server = Awaited<ReturnType<typeof createServer>>;
async function finished(server: Server, id: string) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
    if (view.run.status === 'succeeded') return view;
    assert.notEqual(view.run.status, 'failed');
    await setTimeout(50);
  }
  throw new Error('Task did not finish');
}
async function submit(server: Server) {
  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'PRIVATE_RESET_MARKER' } })).json());
  return run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers, payload: {
    key: randomUUID(), prompt: '调研 SQLite WAL PRIVATE_RESET_MARKER', files: [{ name: 'private.txt', data: Buffer.from('PRIVATE_ATTACHMENT_MARKER').toString('base64') }],
  } })).json());
}

function seedLegacyNote(directory: string) {
  const db = new DatabaseSync(join(directory, 'app.sqlite'));
  const noteId = randomUUID();
  try {
    db.prepare('INSERT INTO notes VALUES (?, ?, ?, 2, ?)').run(noteId, '旧笔记', '原正文', Date.now());
    return noteId;
  } finally { db.close(); }
}

test('upgrade stops a run waiting for the retired tool and preserves its note and approval history', async () => {
  const fixture = await workspace();
  await fixture.server.close();
  try {
    const path = join(fixture.directory, 'app.sqlite');
    const store = new Store(path);
    const item = store.createRun({ prompt: '旧笔记修改', requestKey: randomUUID(), trigger: 'manual' });
    store.close();
    const noteId = seedLegacyNote(fixture.directory);
    const approvalId = randomUUID();
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE runs SET status = 'waiting_approval' WHERE id = ?").run(item.id);
      db.prepare(`INSERT INTO approvals
        (id, runId, taskId, noteId, noteTitle, version, before, after, digest, expiresAt, status)
        VALUES (?, ?, 1, ?, '旧笔记', 2, '原正文', '未应用的新正文', 'fixture', ?, 'pending')`)
        .run(approvalId, item.id, noteId, Date.now() + 60_000);
      db.prepare("INSERT INTO inbox (id, runId, approvalId, eventKey, kind, time) VALUES (?, ?, ?, ?, 'approval', ?)")
        .run(randomUUID(), item.id, approvalId, `approval:${approvalId}`, Date.now());
      db.exec('PRAGMA user_version = 0');
    } finally { db.close(); }
    const server = await createServer(fixture.config);
    try {
      const result = runView.parse((await server.inject({ url: `/api/runs/${item.id}` })).json());
      assert.equal(result.run.status, 'cancelled');
      assert.deepEqual((await server.inject({ url: '/api/inbox' })).json(), []);
      const archive = memoryArchive.parse((await server.inject({ url: '/api/data/memory' })).json());
      assert.deepEqual(archive.notes, [{ title: '旧笔记', markdown: '原正文' }]);
      const exported = await server.inject({ url: '/api/data/export', headers });
      assert.equal(exported.statusCode, 200);
      assert.match(exported.body, /"kind":"noteApproval".*"status":"cancelled"/);
      await finished(server, (await submit(server)).id);
    } finally { await server.close(); }
  } finally { await rm(fixture.root, { recursive: true, force: true }); }
});

test('legacy memory import restores preferences only and remains idempotent across restart', async () => {
  const fixture = await workspace();
  let server = fixture.server;
  try {
    const key = randomUUID();
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', payload: { key, memory } })).statusCode, 403);
    const invalid = { ...memory, notes: [...memory.notes, { title: ' ', markdown: 'invalid' }] };
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory: invalid } })).statusCode, 400);
    const imported = await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory } });
    assert.equal(imported.statusCode, 200);
    assert.deepEqual(memoryImportResult.parse(imported.json()), { preferences: true });
    await server.close();
    server = await createServer(fixture.config);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory } })).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory: { ...memory, notes: [{ title: '其他内容', markdown: 'x' }] } } })).statusCode, 409);
    const exported = await server.inject({ url: '/api/data/memory' });
    assert.match(exported.headers['content-disposition'] ?? '', /halo-memory.json/);
    assert.deepEqual(memoryArchive.parse(exported.json()), { ...memory, notes: [] });
  } finally { await server.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test('export checks the configured or request origin before pausing the workspace', async (t) => {
  const pause = t.mock.method(AgentRuntime.prototype, 'pauseAdmission');
  const host = '127.0.0.1:8788';
  for (const origin of [undefined, 'https://halo.example.com']) {
    const { server, root } = await workspace(origin);
    try {
      const url = '/api/data/export';
      const before = pause.mock.callCount();
      for (const invalid of ['null', 'https://other.example.com', origin ? `http://${host}` : `https://${host}`]) {
        const response = await server.inject({ url, headers: { ...headers, host, origin: invalid } });
        assert.equal(response.statusCode, 403);
      }
      assert.equal(pause.mock.callCount(), before);
      const allowed = await server.inject({ url, headers: { ...headers, host, origin: origin ?? `http://${host}` } });
      assert.equal(allowed.statusCode, 200);
      assert.equal((await server.inject({ url, headers })).statusCode, 200);
    } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
  }
});

test('business export includes all tasks beyond UI limits, attachments and history, while excluding connection secrets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-export-'));
  const directory = join(root, 'data');
  await mkdir(directory, { recursive: true });
  const store = new Store(join(directory, 'app.sqlite'));
  for (let index = 0; index < 205; index += 1) {
    const item = store.createRun({ prompt: `Old run ${index}`, requestKey: randomUUID(), trigger: 'manual' });
    store.finishRun(item, 'succeeded', null);
  }
  store.close();
  seedLegacyNote(directory);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  const server = await createServer({ dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
  try {
    await server.inject({ method: 'PUT', url: '/api/connectors/github/token', headers, payload: { token: 'github_pat_DO_NOT_EXPORT' } });
    const item = await submit(server);
    const done = await finished(server, item.id);
    assert.equal(done.artifacts.length, 1);
    assert.equal((await server.inject({ url: '/api/data/export' })).statusCode, 403);
    const exported = await server.inject({ url: '/api/data/export', headers });
    assert.equal(exported.statusCode, 200);
    const records = exported.body.trim().split('\n').map((line) => z.object({ kind: z.string(), value: z.unknown().optional() }).passthrough().parse(JSON.parse(line)));
    assert.equal(records.filter((entry) => entry.kind === 'run').length, 206);
    assert.equal(records.filter((entry) => entry.kind === 'note').length, 1);
    assert.equal(records.filter((entry) => entry.kind === 'report').length, 1);
    const file = z.object({ data: z.string() }).parse(records.find((entry) => entry.kind === 'attachment')?.value);
    assert.equal(Buffer.from(file.data, 'base64').toString(), 'PRIVATE_ATTACHMENT_MARKER');
    assert.ok(records.some((entry) => entry.kind === 'history'));
    assert.deepEqual(records.at(-1), { kind: 'end', completed: true });
    assert.doesNotMatch(exported.body, /github_pat_DO_NOT_EXPORT|encryptedCredential|encryptedToken|connector.key|submissionId|requestKey/);
    assert.equal((await server.inject({ url: '/api/data/summary' })).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '导出后可继续操作' } })).statusCode, 201);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test('reset requires explicit confirmation and an idle workspace, removes both stores, and starts a usable runtime', async (t) => {
  const fixture = await workspace();
  let server = fixture.server;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  try {
    await server.inject({ method: 'PUT', url: '/api/connectors/github/token', headers, payload: { token: 'github_pat_fixture' } });
    await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key: randomUUID(), memory } });
    const item = await submit(server);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', payload: { confirmation: '重置 Halo' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: 'reset' } })).statusCode, 400);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } })).statusCode, 409);
    assert.equal((await server.inject({ url: '/api/data/export', headers })).statusCode, 409);
    await finished(server, item.id);
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { web: 'deny', github: 'deny' } });
    const follow = await server.inject({ method: 'POST', url: '/api/follow-ups', headers, payload: {
      key: randomUUID(), goal: 'Goal', timezone: 'UTC', source: { kind: 'check_in', time: '09:00', period: { kind: 'daily' } },
    } });
    assert.equal(follow.statusCode, 201);
    assert.equal(dataSummary.parse((await server.inject('/api/data/summary')).json()).followUps, 1);
    const reset = await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } });
    assert.equal(reset.statusCode, 200, reset.body);
    assert.deepEqual(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()), { threads: 1, runs: 0, attachments: 0, schedules: 0, watches: 0, followUps: 0, activeRuns: 0 });
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json()).connection.status, 'disconnected');
    assert.deepEqual(permissions.parse((await server.inject({ url: '/api/permissions' })).json()), { web: 'allow', github: 'ask', gmail: 'ask', calendar: 'ask', drive: 'ask', docs: 'ask', sheets: 'ask', figma: 'ask', slack: 'ask', feishu: 'ask' });
    assert.equal((await server.inject({ url: `/api/threads/${item.threadId}/messages` })).statusCode, 404);
    const names = await readdir(fixture.directory);
    assert.ok(!names.includes('connector.key'));
    assert.ok(!names.some((name) => name.startsWith('.reset-')));
    assert.doesNotMatch((await readFile(join(fixture.directory, 'pi.sqlite'))).toString(), /PRIVATE_RESET_MARKER/);
    const next = await submit(server);
    await finished(server, next.id);
    await server.close();
    server = await createServer(fixture.config);
    assert.equal(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()).runs, 1);
  } finally { await server.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test('a reset startup failure restores original data and returns a failure instead of reporting an empty success', async (t) => {
  const fixture = await workspace();
  const server = fixture.server;
  try {
    await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key: randomUUID(), memory } });
    const originalOpen = AgentRuntime.open;
    let fail = true;
    let resettingHealth: number | undefined;
    t.mock.method(AgentRuntime, 'open', async (...args: Parameters<typeof AgentRuntime.open>) => {
      if (fail) {
        fail = false;
        resettingHealth = (await server.inject({ url: '/health' })).statusCode;
        throw new Error('Fixture startup failure');
      }
      return originalOpen(...args);
    });
    const result = await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } });
    assert.equal(resettingHealth, 503);
    assert.equal(result.statusCode, 500);
    assert.match(result.body, /原工作台已恢复/);
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
    assert.equal(memoryArchive.parse((await server.inject({ url: '/api/data/memory' })).json()).preferences?.language, 'English');
  } finally { await server.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test('export blocks concurrent mutations and resumes admission when the stream finishes', async (t) => {
  const fixture = await workspace();
  const server = fixture.server;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const originalHistory = AgentRuntime.prototype.history;
  t.mock.method(AgentRuntime.prototype, 'history', async function (this: AgentRuntime, ...args: Parameters<AgentRuntime['history']>) {
    entered();
    await gate;
    return originalHistory.call(this, ...args);
  });
  try {
    await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '等待导出' } });
    const exporting = server.inject({ url: '/api/data/export', headers }).then((response) => response);
    await started;
    assert.equal((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '应被阻止' } })).statusCode, 503);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } })).statusCode, 503);
    release();
    assert.equal((await exporting).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '恢复操作' } })).statusCode, 201);
  } finally { release(); await server.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test('aborted mutation request releases mutation tracking so export succeeds', async () => {
  const fixture = await workspace();
  const server = fixture.server;
  try {
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address();
    assert.ok(address && typeof address !== 'string');
    const socket = connect({ host: '127.0.0.1', port: address.port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        socket.write(
          `POST /api/threads HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nx-halo-request: 1\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"title":"partial`,
          (error) => { if (error) reject(error); else resolve(); },
        );
      });
      socket.once('error', reject);
    });
    await setTimeout(50);
    const closed = new Promise<void>((resolve) => { socket.once('close', () => resolve()); });
    socket.destroy();
    await closed;
    await setTimeout(50);
    const exported = await server.inject({ url: '/api/data/export', headers });
    assert.equal(exported.statusCode, 200);
  } finally { await server.close(); await rm(fixture.root, { recursive: true, force: true }); }
});

test('export releases maintenance lock if stream creation throws before send', async (t) => {
  const fixture = await workspace();
  t.after(async () => {
    await fixture.server.close();
    await rm(fixture.root, { recursive: true, force: true });
  });

  t.mock.method(Readable, 'from', () => {
    throw new Error('stream setup boom');
  }, { times: 1 });

  const failed = await fixture.server.inject({ url: '/api/data/export', headers });
  assert.equal(failed.statusCode, 500);

  // Maintenance lock must be released so subsequent API calls succeed instead of 503.
  const summary = await fixture.server.inject({ url: '/api/data/summary' });
  assert.equal(summary.statusCode, 200);
});
