import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { contentHash, MEMORY_TEMPLATE, SOUL_TEMPLATE, workspaceDirectory, WorkspaceMemory } from '../apps/server/agent/workspace-memory.ts';
import { Store } from '../apps/server/storage/store.ts';
import { workspaceFile } from '../packages/contracts/workspace.ts';

test('workspace file API protects writes, validates contents, and detects browser/agent conflicts across restart', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-file-api-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  const config = { dataDir: join(directory, 'data'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  let app = await createServer(config);
  t.after(async () => {
    await app.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    rmSync(directory, { recursive: true, force: true });
  });
  const headers = { 'x-halo-request': '1' };
  const workspace = join(directory, '.halo', 'workspace');
  for (const name of ['SOUL.md', 'MEMORY.md']) {
    const path = `/api/workspace-files/${name}`;
    const get = await app.inject({ url: path });
    assert.equal(get.statusCode, 200);
    assert.equal(get.headers['cache-control'], 'no-store');
    const original = workspaceFile.parse(get.json());
    const content = name === 'SOUL.md' ? '# SOUL\n\nBe direct.\n' : MEMORY_TEMPLATE + '\nA manual fact.\n';
    const payload = { content, version: original.version };
    assert.equal((await app.inject({ method: 'PUT', url: path, payload })).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: path, headers: { ...headers, origin: 'https://other.example' }, payload })).statusCode, 403);
    const saved = await app.inject({ method: 'PUT', url: path, headers, payload });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(workspaceFile.parse(saved.json()).version, contentHash(content));
    assert.equal(readFileSync(join(workspace, name), 'utf8'), content);
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload })).statusCode, 200, 'Retrying a lost response must be idempotent');
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload: { ...payload, content: 'stale draft' } })).statusCode, 409);
    assert.equal(readFileSync(join(workspace, name), 'utf8'), content);
    const version = contentHash(content);
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload: { version, content: '中'.repeat(name === 'SOUL.md' ? 3000 : 12000) } })).statusCode, 413);
    assert.equal((await app.inject({ method: 'PUT', url: path, headers, payload: { version, content: '\ud800' } })).statusCode, 400);
  }
  assert.equal((await app.inject({ url: '/api/workspace-files/OTHER.md' })).statusCode, 400);
  const memoryPath = '/api/workspace-files/MEMORY.md';
  const before = workspaceFile.parse((await app.inject({ url: memoryPath })).json());
  assert.equal((await app.inject({ method: 'PUT', url: memoryPath, headers, payload: { version: before.version, content: before.content + '\n<!-- halo-memory:broken -->' } })).statusCode, 400);
  const store = new Store(join(config.dataDir, 'app.sqlite'));
  const run = store.createRun({ prompt: 'remember a fact', requestKey: randomUUID(), trigger: 'manual' });
  store.dispatchAttempt(store.createAttempt(run.id, 0), 1);
  store.beginOperation({ runId: run.id, taskId: 99, callId: 'remember-99', tool: 'remember', arguments: '{}', replay: 'safe' });
  new WorkspaceMemory(workspace, store).change({ taskId: 99, runId: run.id, version: before.version, change: { action: 'remember', text: 'Saved by the agent.' } });
  store.finishRun(store.getRun(run.id)!, 'succeeded', null);
  store.close();
  const rejected = await app.inject({ method: 'PUT', url: memoryPath, headers, payload: { version: before.version, content: before.content + '\nBrowser draft\n' } });
  assert.equal(rejected.statusCode, 409);
  assert.match(readFileSync(join(workspace, 'MEMORY.md'), 'utf8'), /Saved by the agent/);
  await app.close(); app = await createServer(config);
  assert.match(workspaceFile.parse((await app.inject({ url: memoryPath })).json()).content, /Saved by the agent/);
  const soul = workspaceFile.parse((await app.inject({ url: '/api/workspace-files/SOUL.md' })).json());
  assert.equal((await app.inject({ method: 'PUT', url: '/api/workspace-files/SOUL.md', headers, payload: { version: soul.version, content: '' } })).statusCode, 200);
  rmSync(join(workspace, 'SOUL.md'));
  assert.equal(workspaceFile.parse((await app.inject({ url: '/api/workspace-files/SOUL.md' })).json()).content, '');
  symlinkSync(join(workspace, 'MEMORY.md'), join(workspace, 'SOUL.md'));
  assert.equal((await app.inject({ method: 'PUT', url: '/api/workspace-files/SOUL.md', headers, payload: { version: contentHash(''), content: 'Forbidden' } })).statusCode, 500);
  assert.match(readFileSync(join(workspace, 'MEMORY.md'), 'utf8'), /Saved by the agent/);
});

test('config.workspaceDir and HALO_WORKSPACE_DIR isolate SOUL.md and MEMORY.md from process.env.HOME', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-workspace-isolation-'));
  const homeDir = join(directory, 'home');
  const homeWorkspace = join(homeDir, '.halo', 'workspace');
  const workspaceA = join(directory, 'workspace-a');
  const workspaceB = join(directory, 'workspace-b');
  const previousHome = process.env.HOME;
  const previousWorkspaceDir = process.env.HALO_WORKSPACE_DIR;
  process.env.HOME = homeDir;
  delete process.env.HALO_WORKSPACE_DIR;

  const configA = readConfig({ HALO_DATA_DIR: join(directory, 'data-a'), HALO_WORKSPACE_DIR: workspaceA, HALO_DEMO: '1' });
  assert.equal(configA.workspaceDir, resolve(workspaceA));

  let appA: Awaited<ReturnType<typeof createServer>> | undefined;
  let appB: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await appA?.close();
    await appB?.close();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousWorkspaceDir === undefined) delete process.env.HALO_WORKSPACE_DIR; else process.env.HALO_WORKSPACE_DIR = previousWorkspaceDir;
    rmSync(directory, { recursive: true, force: true });
  });

  appA = await createServer(configA);
  const headers = { 'x-halo-request': '1' };
  assert.equal(existsSync(homeWorkspace), false, 'Configured workspaceDir must not create or touch ~/.halo/workspace');

  const soulA = workspaceFile.parse((await appA.inject({ url: '/api/workspace-files/SOUL.md' })).json());
  assert.equal(soulA.content, SOUL_TEMPLATE);
  const updatedSoulA = '# SOUL\n\nIsolated workspace A.\n';
  assert.equal((await appA.inject({
    method: 'PUT', url: '/api/workspace-files/SOUL.md', headers,
    payload: { content: updatedSoulA, version: soulA.version },
  })).statusCode, 200);

  const memoryA = workspaceFile.parse((await appA.inject({ url: '/api/workspace-files/MEMORY.md' })).json());
  const updatedMemoryA = MEMORY_TEMPLATE + '\nFact in workspace A.\n';
  assert.equal((await appA.inject({
    method: 'PUT', url: '/api/workspace-files/MEMORY.md', headers,
    payload: { content: updatedMemoryA, version: memoryA.version },
  })).statusCode, 200);

  assert.equal(readFileSync(join(workspaceA, 'SOUL.md'), 'utf8'), updatedSoulA);
  assert.equal(readFileSync(join(workspaceA, 'MEMORY.md'), 'utf8'), updatedMemoryA);
  assert.equal(existsSync(homeWorkspace), false);

  process.env.HALO_WORKSPACE_DIR = workspaceB;
  assert.equal(workspaceDirectory(), resolve(workspaceB));
  assert.equal(workspaceDirectory(workspaceA), resolve(workspaceA));

  appB = await createServer({
    dataDir: join(directory, 'data-b'),
    host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined,
  });
  const soulB = workspaceFile.parse((await appB.inject({ url: '/api/workspace-files/SOUL.md' })).json());
  assert.equal(soulB.content, SOUL_TEMPLATE);
  const updatedSoulB = '# SOUL\n\nIsolated workspace B.\n';
  assert.equal((await appB.inject({
    method: 'PUT', url: '/api/workspace-files/SOUL.md', headers,
    payload: { content: updatedSoulB, version: soulB.version },
  })).statusCode, 200);

  assert.equal(readFileSync(join(workspaceB, 'SOUL.md'), 'utf8'), updatedSoulB);
  assert.equal(readFileSync(join(workspaceA, 'SOUL.md'), 'utf8'), updatedSoulA);
  assert.equal(existsSync(homeWorkspace), false);
});
