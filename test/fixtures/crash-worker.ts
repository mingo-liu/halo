import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { createServer } from '../../apps/server/http.ts';
import { run, runView, thread } from '../../packages/contracts/index.ts';

const dataDir = process.argv[2];
if (!dataDir || !process.send) throw new Error('Expected data directory and IPC channel.');
const port = 8788;
const password = 'a-test-only-passphrase';
const server = await createServer({ dataDir, password, port, host: '127.0.0.1', demo: true, concurrency: 1, model: 'faux-1', origin: undefined, searchKey: undefined });
const mutation = { 'x-halo-request': '1', 'content-type': 'application/json' };
const login = await server.inject({ method: 'POST', url: '/api/login', headers: mutation, payload: { password } });
const token = login.headers['set-cookie'];
if (typeof token !== 'string') throw new Error('Could not authenticate crash test.');
const cookie = token.split(';')[0];
if (!cookie) throw new Error('Session cookie was empty.');
const headers = { ...mutation, cookie };
const created = thread.parse((await server.inject({
  method: 'POST', url: '/api/threads', payload: { title: '重启恢复验证' }, headers,
})).json());
const submitted = run.parse((await server.inject({
  method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
  payload: { key: randomUUID(), prompt: '写一份 SQLite WAL 简报。' },
})).json());
for (let attempt = 0; attempt < 50; attempt += 1) {
  const live = runView.parse((await server.inject({ url: `/api/runs/${submitted.id}`, headers: { cookie } })).json());
  if (live.run.status === 'running' && live.items.length > 0) {
    process.send({ runId: submitted.id, cookie });
    break;
  }
  await setTimeout(25);
}
