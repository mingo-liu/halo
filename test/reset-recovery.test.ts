import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { dataSummary } from '../packages/contracts/data.ts';
import { history, run, runView, thread } from '../packages/contracts/index.ts';

const worker = fileURLToPath(new URL('./fixtures/reset-worker.ts', import.meta.url));
const headers = { 'x-halo-request': '1' };
const prompt = '调研 SQLite WAL RESET_RECOVERY_TEST';
const token = 'fixture-reset-credential';

function config(dataDir: string, workspaceDir: string) {
  return { dataDir, workspaceDir, host: '127.0.0.1', port: 8788, concurrency: 1, demo: true, origin: undefined };
}

async function seed(dataDir: string, workspaceDir: string) {
  const app = await createServer(config(dataDir, workspaceDir));
  try {
    const created = thread.parse((await app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '重置恢复测试' } })).json());
    const item = run.parse((await app.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
      payload: { key: randomUUID(), prompt } })).json());
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = runView.parse((await app.inject({ url: `/api/runs/${item.id}` })).json());
      if (view.run.status === 'succeeded') return item;
      assert.notEqual(view.run.status, 'failed');
      await setTimeout(25);
    }
    throw new Error('Fixture run did not finish');
  } finally { await app.close(); }
}

for (const point of ['staging', 'initializing', 'restoring', 'committed']) {
  test(`a process killed during reset at ${point} opens the correct workspace on restart`, { timeout: 15_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'halo-reset-crash-'));
    const dataDir = join(root, 'data');
    const workspaceDir = join(root, 'workspace');
    try {
      const item = await seed(dataDir, workspaceDir);
      const credentials = new ConnectorCredentials(dataDir);
      const store = new Store(join(dataDir, 'app.sqlite'));
      try {
        store.connectors.saveAccountAndServices(
          { providerId: 'github', accountKey: 'default', subject: 'fixture', label: 'fixture', encryptedCredential: credentials.encrypt(token), metadata: {}, updatedAt: Date.now() },
          [{ serviceId: 'github', providerId: 'github', accountKey: 'default', revision: randomUUID(), checkedAt: Date.now(), message: '', state: {} }],
        );
      }
      finally { store.close(); }

      const child = spawn(process.execPath, [worker, dataDir, point], {
        env: { ...process.env, HOME: join(root, 'home'), HALO_WORKSPACE_DIR: workspaceDir }, stdio: ['ignore', 'ignore', 'pipe'],
      });
      let errors = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
      try {
        const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
        assert.deepEqual([code, signal], [null, 'SIGKILL'], errors);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await exited;
        }
      }

      assert.match(await readFile(join(dataDir, '.reset-state.json'), 'utf8'), new RegExp(`"phase":"${point}"`));
      for (let boot = 0; boot < 2; boot += 1) {
        const app = await createServer(config(dataDir, workspaceDir));
        try {
          assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
          const summary = dataSummary.parse((await app.inject({ url: '/api/data/summary' })).json());
          const messages = await app.inject({ url: `/api/threads/${item.threadId}/messages` });
          if (point === 'committed') {
            assert.equal(summary.runs, 0);
            assert.equal(messages.statusCode, 404);
            assert.ok(!(await readdir(dataDir)).includes('connector.key'));
          } else {
            assert.equal(summary.runs, 1);
            assert.ok(history.parse(messages.json()).items.some((message) => message.kind === 'message' && message.role === 'user' && message.text === prompt));
            const db = new DatabaseSync(join(dataDir, 'app.sqlite'), { readOnly: true });
            try {
              const encrypted = db.prepare("SELECT encryptedCredential FROM connector_accounts WHERE providerId = 'github'").get()?.encryptedCredential;
              assert.ok(typeof encrypted === 'string');
              assert.equal(credentials.decrypt(encrypted), token);
            } finally { db.close(); }
          }
          assert.ok(!(await readdir(dataDir)).some((name) => name.startsWith('.reset-')));
        } finally { await app.close(); }
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('startup preserves unrecognized legacy reset files and refuses an incomplete reset snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-reset-invalid-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  try {
    const originalApp = await createServer(config(dataDir, workspaceDir));
    await originalApp.close();
    const id = randomUUID();
    const staged = join(dataDir, `.reset-${id}`);
    const original = await readFile(join(dataDir, 'app.sqlite'));
    await mkdir(staged);
    await rename(join(dataDir, 'app.sqlite'), join(staged, 'app.sqlite'));
    await assert.rejects(createServer(config(dataDir, workspaceDir)), /Unrecognized Halo reset files/);
    assert.ok(!(await readdir(dataDir)).includes('app.sqlite'));

    await writeFile(join(dataDir, '.reset-state.json'), JSON.stringify({ version: 1, id, phase: 'initializing', files: ['app.sqlite', 'pi.sqlite'] }));
    await assert.rejects(createServer(config(dataDir, workspaceDir)), /Incomplete Halo reset snapshot/);
    assert.deepEqual(await readFile(join(staged, 'app.sqlite')), original);
    assert.ok((await readdir(dataDir)).includes('pi.sqlite'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
