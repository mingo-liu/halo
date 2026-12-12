import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { history, isTerminal, run, runView, thread } from '../packages/contracts/index.ts';

const execute = promisify(execFile);
const headers = { 'x-halo-request': '1' };

test('concurrent initialization migrates old databases and creates one durable main conversation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-main-init-'));
  const path = join(directory, 'app.sqlite');
  const oldId = randomUUID();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, piId INTEGER UNIQUE) STRICT;`);
  db.prepare('INSERT INTO threads VALUES (?, ?, 1, 1, 42)').run(oldId, '主会话');
  db.close();
  try {
    const script = `import { Store } from ${JSON.stringify(new URL('../apps/server/storage/store.ts', import.meta.url).href)};
      const store = new Store(process.argv[1]);
      process.stdout.write(JSON.stringify(store.getMainThread()));
      store.close();`;
    const results = await Promise.all(Array.from({ length: 4 }, () => execute(process.execPath, ['--input-type=module', '-e', script, path])));
    const mains = results.map(({ stdout }) => thread.parse(JSON.parse(stdout)));
    assert.equal(new Set(mains.map(({ id }) => id)).size, 1);
    const main = mains[0];
    assert.ok(main);
    assert.equal(main.kind, 'main');
    assert.notEqual(main.id, oldId);
    const store = new Store(path);
    try {
      assert.equal(store.listThreads().filter(({ kind }) => kind === 'main').length, 1);
      assert.equal(store.getMainThread().id, main.id);
      assert.partialDeepStrictEqual(store.getThread(oldId), { title: '主会话', kind: 'chat', piId: 42 });
      assert.equal(store.createThread('普通会话').kind, 'chat');
    } finally { store.close(); }
    const check = new DatabaseSync(path);
    try {
      assert.throws(() => check.prepare("INSERT INTO threads (id, title, createdAt, updatedAt, kind) VALUES (?, '重复主会话', 1, 1, 'main')").run(randomUUID()), /UNIQUE/);
    } finally { check.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('main conversation APIs preserve identity and reject archive, deletion and identity changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-main-api-'));
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace'), HALO_DEMO: '1' });
  let server = await createServer(config);
  try {
    const results = await Promise.all(Array.from({ length: 8 }, () => server.inject({ url: '/api/threads/main' })));
    const mains = results.map((result) => { assert.equal(result.statusCode, 200); return thread.parse(result.json()); });
    const main = mains[0];
    assert.ok(main);
    assert.ok(mains.every(({ id }) => id === main.id));
    assert.deepEqual(history.parse((await server.inject({ url: `/api/threads/${main.id}/messages` })).json()), { items: [], cursor: null });
    assert.equal((await server.inject({ method: 'PATCH', url: `/api/threads/${main.id}`, headers, payload: { archived: true, title: '不得部分修改' } })).statusCode, 409);
    assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${main.id}`, headers })).statusCode, 409);
    assert.equal((await server.inject({ method: 'PATCH', url: `/api/threads/${main.id}`, headers, payload: { kind: 'chat' } })).statusCode, 400);
    assert.deepEqual(thread.parse((await server.inject({ url: '/api/threads/main' })).json()), main);
    const ordinary = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '主会话', kind: 'main' } })).json());
    assert.equal(ordinary.kind, 'chat');
    assert.equal((await server.inject({ method: 'PATCH', url: `/api/threads/${ordinary.id}`, headers, payload: { kind: 'main' } })).statusCode, 400);
    await server.close();
    server = await createServer(config);
    assert.deepEqual(thread.parse((await server.inject({ url: '/api/threads/main' })).json()), main);
    assert.equal(thread.array().parse((await server.inject({ url: '/api/threads' })).json()).filter(({ kind }) => kind === 'main').length, 1);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('main history and model context survive restart and backup, stay isolated, and are cleared by reset', { timeout: 25_000 }, async (t) => {
  const requests: string[] = [];
  const model = createModelServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'main-test', object: 'chat.completion.chunk', created: 1, model: 'main-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'MAIN_REPLY' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const root = await mkdtemp(join(tmpdir(), 'halo-main-history-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const backupDir = await mkdtemp(join(tmpdir(), 'halo-main-backup-'));
  const restoreDir = await mkdtemp(join(tmpdir(), 'halo-main-restore-'));
  const config = readConfig({ HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: workspaceDir });
  let server = await createServer(config);
  await configureModel(server, { model: 'main-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => {
    await server.close();
    model.close();
    model.closeAllConnections();
    await Promise.all([root, backupDir, restoreDir].map((path) => rm(path, { recursive: true, force: true })));
  });
  async function submit(threadId: string, prompt: string, files: { name: string; data: string }[] = []) {
    const result = await server.inject({ method: 'POST', url: `/api/threads/${threadId}/runs`, headers, payload: { key: randomUUID(), prompt, files } });
    assert.equal(result.statusCode, 202, result.body);
    const item = run.parse(result.json());
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${item.id}` })).json());
      if (isTerminal(view.run.status)) { assert.equal(view.run.status, 'succeeded', JSON.stringify(view.run)); return; }
      await setTimeout(25);
    }
    assert.fail('Task did not finish');
  }
  const main = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
  await submit(main.id, 'MAIN_CONTEXT_MARKER', [{ name: 'main.txt', data: Buffer.from('MAIN_ATTACHMENT_MARKER').toString('base64') }]);
  const ordinary = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '独立会话' } })).json());
  await submit(ordinary.id, 'ORDINARY_CONTEXT_MARKER');
  assert.doesNotMatch(requests[1] ?? '', /MAIN_CONTEXT_MARKER|MAIN_ATTACHMENT_MARKER/);
  await server.close();
  server = await createServer(config);
  assert.equal(thread.parse((await server.inject({ url: '/api/threads/main' })).json()).id, main.id);
  await submit(main.id, 'MAIN_FOLLOWUP_MARKER');
  assert.match(requests[2] ?? '', /MAIN_CONTEXT_MARKER/);
  assert.match(requests[2] ?? '', /MAIN_REPLY/);
  assert.doesNotMatch(requests[2] ?? '', /ORDINARY_CONTEXT_MARKER/);
  const messages = history.parse((await server.inject({ url: `/api/threads/${main.id}/messages` })).json());
  assert.equal(messages.items.filter((item) => item.kind === 'message' && item.role === 'user').length, 2);
  const exported = await server.inject({ url: '/api/data/export', headers });
  assert.equal(exported.statusCode, 200);
  const records = exported.body.trim().split('\n').map((line) => z.object({ kind: z.string(), value: z.unknown().optional() }).passthrough().parse(JSON.parse(line)));
  const exportedMain = records.filter((record) => record.kind === 'thread').map((record) => thread.parse(record.value)).find(({ kind }) => kind === 'main');
  assert.equal(exportedMain?.id, main.id);
  assert.match(exported.body, /MAIN_CONTEXT_MARKER/);
  await server.close();
  const backup = await execute(process.execPath, [fileURLToPath(new URL('../apps/server/storage/backup.ts', import.meta.url)), backupDir], {
    env: { ...process.env, HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: workspaceDir, HOME: dataDir },
  });
  for (const name of ['app.sqlite', 'pi.sqlite', 'connector.key']) await copyFile(join(backup.stdout.trim(), name), join(restoreDir, name));
  server = await createServer({ ...config, dataDir: restoreDir });
  assert.equal(thread.parse((await server.inject({ url: '/api/threads/main' })).json()).id, main.id);
  assert.deepEqual(history.parse((await server.inject({ url: `/api/threads/${main.id}/messages` })).json()), messages);
  await submit(main.id, 'AFTER_BACKUP_MARKER');
  assert.match(requests[3] ?? '', /MAIN_CONTEXT_MARKER/);
  assert.match(requests[3] ?? '', /MAIN_FOLLOWUP_MARKER/);
  assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } })).statusCode, 200);
  const resetMain = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
  assert.notEqual(resetMain.id, main.id);
  assert.deepEqual(history.parse((await server.inject({ url: `/api/threads/${resetMain.id}/messages` })).json()), { items: [], cursor: null });
  assert.equal((await server.inject({ url: `/api/threads/${main.id}/messages` })).statusCode, 404);
  await configureModel(server, { model: 'main-model', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  await submit(resetMain.id, 'NEW_MAIN_MARKER');
  assert.doesNotMatch(requests[4] ?? '', /MAIN_CONTEXT_MARKER|AFTER_BACKUP_MARKER/);
  await server.close();
  server = await createServer({ ...config, dataDir: restoreDir });
  assert.equal(thread.parse((await server.inject({ url: '/api/threads/main' })).json()).id, resetMain.id);
});
