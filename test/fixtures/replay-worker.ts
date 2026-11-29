import { randomUUID } from 'node:crypto';
import { readConfig } from '../../apps/server/config.ts';
import { createServer } from '../../apps/server/http.ts';
import { run, thread } from '../../packages/contracts/index.ts';

const [dataDir, baseUrl] = process.argv.slice(2);
if (!dataDir || !baseUrl || !process.send) throw new Error('Expected data directory, model URL and IPC channel.');
const server = await createServer(readConfig({ HALO_DATA_DIR: dataDir, HALO_MODEL: 'retry-model', HALO_MODEL_API: 'chat-completions',
  OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: baseUrl }));
const headers = { 'x-halo-request': '1' };
const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '副作用崩溃恢复' } })).json());
const item = run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
  payload: { key: randomUUID(), prompt: '执行一次命令' } })).json());
process.send({ runId: item.id });
