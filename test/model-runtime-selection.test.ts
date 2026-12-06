import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import type { LightMyRequestResponse } from 'fastify';
import { createServer } from '../apps/server/http.ts';
import { readConfig } from '../apps/server/config.ts';
import { isTerminal, run, runView, thread } from '../packages/contracts/index.ts';

test('runtime retries and restart retain the selected provider while the next task uses the new default', { timeout: 20000 }, async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-provider-runtime-'));
  t.mock.method(os, 'homedir', () => directory); syncBuiltinESMExports();
  const requests: { model: string; key: string | undefined }[] = [];
  const fixture = httpServer(async (request, response) => {
    let input = ''; for await (const chunk of request) input += chunk;
    const body = z.object({ model: z.string() }).parse(JSON.parse(input));
    requests.push({ model: body.model, key: request.headers.authorization });
    if (requests.length === 1) { response.writeHead(503, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Service temporarily unavailable' } })); return; }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: `Answer from ${body.model}` }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  const address = fixture.address(); assert.ok(address && typeof address === 'object');
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data') });
  let server: Awaited<ReturnType<typeof createServer>> = await createServer(config);
  t.after(async () => { await server.close(); fixture.close(); fixture.closeAllConnections(); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(directory, { recursive: true, force: true }); });
  const headers = { 'x-halo-request': '1' };
  const connections: string[] = [];
  for (const name of ['first', 'second']) {
    const result: LightMyRequestResponse = await server.inject({ method: 'POST', url: '/api/providers/custom', headers, payload: { name, baseUrl: `http://127.0.0.1:${address.port}/v1`,
      api: 'chat-completions', apiKey: `${name}-secret`, modelIds: [name] } });
    assert.equal(result.statusCode, 201);
    connections.push(z.object({ id: z.string() }).parse(result.json()).id);
  }
  async function select(index: number) {
    const response = await server.inject({ method: 'PUT', url: '/api/providers/defaults', headers, payload: { chat: { providerId: connections[index], modelId: index === 0 ? 'first' : 'second' }, tools: null } });
    assert.equal(response.statusCode, 200, response.body);
  }
  const main = thread.parse((await server.inject('/api/threads/main')).json());
  async function submit() {
    const response = await server.inject({ method: 'POST', url: `/api/threads/${main.id}/runs`, headers, payload: { key: randomUUID(), prompt: 'Fixture only' } });
    assert.equal(response.statusCode, 202, response.body); return run.parse(response.json());
  }
  async function wait(id: string, status: string) {
    for (let i = 0; i < 150; i++) {
      const view = runView.parse((await server.inject(`/api/runs/${id}`)).json());
      if (view.run.status === status) return view;
      if (isTerminal(view.run.status)) assert.fail(`Unexpected terminal state: ${view.run.status}: ${view.run.error}`);
      await setTimeout(20);
    }
    throw new Error(`Task did not reach ${status}`);
  }
  await select(0);
  const first = await submit();
  await wait(first.id, 'retry_wait');
  await select(1);
  assert.equal((await server.inject({ method: 'DELETE', url: `/api/providers/${connections[0]}`, headers })).statusCode, 409);
  await server.close(); server = await createServer(config);
  const db = new DatabaseSync(join(config.dataDir, 'app.sqlite'));
  db.prepare('UPDATE runs SET nextRetryAt = ? WHERE id = ?').run(Date.now() - 1, first.id); db.close();
  await wait(first.id, 'succeeded');
  const next = await submit(); await wait(next.id, 'succeeded');
  assert.deepEqual(requests, [{ model: 'first', key: 'Bearer first-secret' }, { model: 'first', key: 'Bearer first-secret' }, { model: 'second', key: 'Bearer second-secret' }]);
});
