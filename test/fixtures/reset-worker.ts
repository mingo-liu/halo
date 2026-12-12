import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { mock } from 'node:test';
import { AgentRuntime } from '../../apps/server/agent/runtime.ts';
import { createServer } from '../../apps/server/http.ts';

const [dataDir, point] = process.argv.slice(2);
if (!dataDir || !point) throw new Error('Expected a data directory and an interruption point.');

function interrupt(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('SIGKILL did not stop the reset worker.');
}

const isStagedFile = (path: string) => basename(dirname(path)).startsWith('.reset-');
const rename = fs.rename;
mock.method(fs, 'rename', async (source: string, destination: string) => {
  await rename(source, destination);
  if (point === 'staging' && source === join(dataDir, 'app.sqlite') && isStagedFile(destination)) interrupt();
  if (point === 'restoring' && destination === join(dataDir, 'app.sqlite') && isStagedFile(source)) interrupt();
});
const rm = fs.rm;
mock.method(fs, 'rm', async (path: string, options?: Parameters<typeof rm>[1]) => {
  await rm(path, options);
  if (point === 'committed' && basename(path) === 'app.sqlite' && isStagedFile(path)) interrupt();
});
syncBuiltinESMExports();

const server = await createServer({ dataDir, workspaceDir: process.env.HALO_WORKSPACE_DIR, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
const openRuntime = AgentRuntime.open;
mock.method(AgentRuntime, 'open', async (...args: Parameters<typeof openRuntime>) => {
  // Store has opened the replacement app.sqlite. The replacement Pi database has yet to open.
  if (point === 'initializing') interrupt();
  if (point === 'restoring') throw new Error('Fixture replacement startup failure');
  return openRuntime(...args);
});
try {
  await server.inject({ method: 'POST', url: '/api/data/reset', headers: { 'x-halo-request': '1' }, payload: { confirmation: '重置 Halo' } });
  throw new Error(`Reset completed without reaching interruption point ${point}`);
} finally { await server.close(); }
