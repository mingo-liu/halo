import { randomUUID } from 'node:crypto';
import { readConfig } from '../../apps/server/config.ts';
import { createServer } from '../../apps/server/http.ts';
import { run, thread } from '../../packages/contracts/index.ts';

const [dataDir] = process.argv.slice(2);
if (!dataDir || !process.send) throw new Error('Expected data directory and IPC channel.');
const server = await createServer(readConfig({ HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: process.env.HALO_WORKSPACE_DIR }));
const headers = { 'x-halo-request': '1' };
const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '副作用崩溃恢复' } })).json());
const item = run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
  payload: { key: randomUUID(), prompt: '执行一次命令' } })).json());
process.send({ runId: item.id });
