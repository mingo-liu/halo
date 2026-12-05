import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { dataSummary, memoryArchive, memoryImportResult } from '../packages/contracts/data.ts';
import { githubConnection, permissions, run, runView, thread } from '../packages/contracts/index.ts';
import { createServer } from '../apps/server/http.ts';
import { AgentRuntime } from '../apps/server/agent/runtime.ts';
import { Store } from '../apps/server/storage/store.ts';

const headers = { 'x-halo-request': '1' };
const memory = { version: 1, notes: [{ title: '导入的笔记', markdown: 'PRIVATE_MEMORY_MARKER' }], preferences: { language: 'English', format: '列表', topics: '数据库' } };
async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), 'halo-data-'));
  const config = { dataDir: directory, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined, model: 'faux-1' } satisfies Parameters<typeof createServer>[0];
  return { directory, config, server: await createServer(config) };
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

test('memory import validates atomically, appends notes and prevents duplicate submissions across restart', async () => {
  const fixture = await workspace();
  let server = fixture.server;
  try {
    const key = randomUUID();
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', payload: { key, memory } })).statusCode, 403);
    const invalid = { ...memory, notes: [...memory.notes, { title: ' ', markdown: 'invalid' }] };
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory: invalid } })).statusCode, 400);
    assert.equal(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()).notes, 0);
    const imported = await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory } });
    assert.equal(imported.statusCode, 200);
    assert.deepEqual(memoryImportResult.parse(imported.json()), { notes: 1, preferences: true });
    await server.close();
    server = await createServer(fixture.config);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory } })).statusCode, 200);
    assert.equal(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()).notes, 1);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key, memory: { ...memory, notes: [{ title: '其他内容', markdown: 'x' }] } } })).statusCode, 409);
    const exported = await server.inject({ url: '/api/data/memory' });
    assert.match(exported.headers['content-disposition'] ?? '', /halo-memory.json/);
    assert.deepEqual(memoryArchive.parse(exported.json()), memory);
  } finally { await server.close(); await rm(fixture.directory, { recursive: true, force: true }); }
});

test('business export includes all tasks beyond UI limits, attachments and history, while excluding connection secrets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-export-'));
  const store = new Store(join(directory, 'app.sqlite'));
  for (let index = 0; index < 205; index += 1) {
    const item = store.createRun({ prompt: `Old run ${index}`, requestKey: randomUUID(), trigger: 'manual' });
    store.finishRun(item, 'succeeded', null);
  }
  store.close();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  const server = await createServer({ dataDir: directory, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined, model: 'faux-1' });
  try {
    await server.inject({ method: 'PUT', url: '/api/connectors/github', headers, payload: { token: 'github_pat_DO_NOT_EXPORT' } });
    const item = await submit(server);
    const done = await finished(server, item.id);
    const report = done.artifacts[0];
    assert.ok(report);
    await server.inject({ method: 'POST', url: '/api/notes', headers, payload: { artifactId: report.id } });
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
    assert.doesNotMatch(exported.body, /github_pat_DO_NOT_EXPORT|encryptedToken|connector.key|submissionId|requestKey/);
    assert.equal((await server.inject({ url: '/api/data/summary' })).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '导出后可继续操作' } })).statusCode, 201);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('reset requires explicit confirmation and an idle workspace, removes both stores, and starts a usable runtime', async (t) => {
  const fixture = await workspace();
  let server = fixture.server;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  try {
    await server.inject({ method: 'PUT', url: '/api/connectors/github', headers, payload: { token: 'github_pat_fixture' } });
    await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key: randomUUID(), memory } });
    const item = await submit(server);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', payload: { confirmation: '重置 Halo' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: 'reset' } })).statusCode, 400);
    assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } })).statusCode, 409);
    assert.equal((await server.inject({ url: '/api/data/export', headers })).statusCode, 409);
    await finished(server, item.id);
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { web: 'deny', github: 'deny', notes: 'deny' } });
    const reset = await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } });
    assert.equal(reset.statusCode, 200, reset.body);
    assert.deepEqual(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()), { threads: 1, runs: 0, notes: 0, attachments: 0, schedules: 0, activeRuns: 0 });
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
    assert.equal(githubConnection.parse((await server.inject({ url: '/api/connectors/github' })).json()).status, 'disconnected');
    assert.deepEqual(permissions.parse((await server.inject({ url: '/api/permissions' })).json()), { web: 'allow', github: 'ask', gmail: 'ask', calendar: 'ask', notes: 'ask' });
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
  } finally { await server.close(); await rm(fixture.directory, { recursive: true, force: true }); }
});

test('a reset startup failure restores original data and returns a failure instead of reporting an empty success', async (t) => {
  const fixture = await workspace();
  const server = fixture.server;
  try {
    await server.inject({ method: 'POST', url: '/api/data/memory', headers, payload: { key: randomUUID(), memory } });
    const originalOpen = AgentRuntime.open;
    let fail = true;
    t.mock.method(AgentRuntime, 'open', async (...args: Parameters<typeof AgentRuntime.open>) => {
      if (fail) { fail = false; throw new Error('Fixture startup failure'); }
      return originalOpen(...args);
    });
    const result = await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } });
    assert.equal(result.statusCode, 500);
    assert.match(result.body, /原工作台已恢复/);
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
    assert.equal(dataSummary.parse((await server.inject({ url: '/api/data/summary' })).json()).notes, 1);
    assert.match((await server.inject({ url: '/api/data/memory' })).body, /PRIVATE_MEMORY_MARKER/);
  } finally { await server.close(); await rm(fixture.directory, { recursive: true, force: true }); }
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
  } finally { release(); await server.close(); await rm(fixture.directory, { recursive: true, force: true }); }
});
