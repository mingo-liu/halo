import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { createModels } from '@earendil-works/pi-ai/models';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { currentModelInfo, modelProvider } from '../apps/server/models/provider.ts';
import { modelInfo, modelUpdate } from '../packages/contracts/model.ts';
import { isTerminal, run, runView, thread } from '../packages/contracts/index.ts';
import { Store } from '../apps/server/storage/store.ts';

test('model details distinguish provider defaults from explicit off and unsupported reasoning', () => {
  const credentials = { OPENAI_API_KEY: 'fixture-secret', OPENAI_BASE_URL: 'https://private.example/v1' };
  assert.deepEqual(currentModelInfo(readConfig({ ...credentials, HALO_MODEL: 'gpt-6-sol' })), {
    id: 'gpt-6-sol', name: 'GPT-6 Sol', reasoning: 'off', levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  });
  assert.equal(currentModelInfo(readConfig({ ...credentials, HALO_MODEL: 'gpt-4.1' })).reasoning, 'unavailable');
  for (const settings of [{ HALO_MODEL: 'custom-model' }, { HALO_MODEL: 'gpt-6-sol', HALO_MODEL_API: 'chat-completions' }]) {
    assert.equal(currentModelInfo(readConfig({ ...credentials, ...settings })).reasoning, 'default');
  }
  assert.deepEqual(currentModelInfo(readConfig({ HALO_DEMO: '1', HALO_MODEL: 'ignored-in-demo' })), {
    id: 'faux-1', name: 'Demo', reasoning: 'unavailable', levels: [],
  });
  const deepseek = readConfig({ ...credentials, OPENAI_BASE_URL: 'https://api.deepseek.com', HALO_MODEL: 'deepseek-flash' });
  assert.equal(deepseek.demo, false);
  if (deepseek.demo) return;
  assert.deepEqual(currentModelInfo(deepseek).levels, ['off', 'low', 'high', 'max']);
  assert.equal(currentModelInfo(deepseek).reasoning, 'high');
  assert.equal(currentModelInfo(deepseek, 'max').reasoning, 'max');
  assert.equal(currentModelInfo(deepseek, 'medium').reasoning, 'high');
  const resolved = modelProvider(deepseek).getModels()[0];
  assert.equal(resolved?.reasoning, true);
  assert.equal(resolved?.thinkingLevelMap?.max, 'max');
  assert.equal(resolved?.provider, 'openai');
  assert.equal(resolved?.maxTokens, 16_384);
});

test('model details API returns validated public metadata without credentials or endpoint', async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-model-info-'));
  t.mock.method(os, 'homedir', () => directory);
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_MODEL: 'custom-model',
    OPENAI_API_KEY: 'fixture-secret', OPENAI_BASE_URL: 'https://private.example/v1' });
  const server = await createServer(config);
  try {
    const response = await server.inject({ url: '/api/model' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(modelInfo.parse(response.json()), {
      id: 'custom-model', name: 'custom-model', reasoning: 'default', levels: [],
    });
    assert.doesNotMatch(response.body, /fixture-secret|private\.example|apiKey|baseUrl/);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/model', payload: { id: config.model, reasoning: 'high' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/model', headers: { 'x-halo-request': '1' }, payload: { id: config.model, reasoning: 'high' } })).statusCode, 400);
  } finally { await server.close(); }
});

test('DeepSeek selections are encoded in both provider APIs without live model calls', async () => {
  for (const api of ['responses', 'chat-completions']) {
    const config = readConfig({ HALO_MODEL: 'deepseek-flash', HALO_MODEL_API: api, OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: 'https://api.deepseek.com' });
    assert.equal(config.demo, false);
    if (config.demo) return;
    const models = createModels();
    models.setProvider(modelProvider(config));
    const model = models.getModel('openai', config.model);
    assert.ok(model);
    for (const reasoning of currentModelInfo(config).levels) {
      let payload: unknown;
      await models.completeSimple(model, { messages: [{ role: 'user', content: 'Fixture', timestamp: 1 }] }, {
        ...(reasoning === 'off' ? {} : { reasoning }),
        fetch: async (_url, init) => {
          assert.ok(init);
          assert.equal(typeof init?.body, 'string');
          payload = JSON.parse(String(init.body));
          const event = api === 'responses'
            ? { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } }
            : { id: 'c', object: 'chat.completion.chunk', created: 1, model: config.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: 'Fixture' }, finish_reason: 'stop' }] };
          return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const body = z.object({ reasoning: z.object({ effort: z.string() }).optional(),
        thinking: z.object({ type: z.string() }).optional(), reasoning_effort: z.string().optional() }).parse(payload);
      if (api === 'responses') assert.equal(body.reasoning?.effort, reasoning === 'off' ? 'none' : reasoning);
      else {
        assert.equal(body.thinking?.type, reasoning === 'off' ? 'disabled' : 'enabled');
        if (reasoning !== 'off') assert.equal(body.reasoning_effort, reasoning);
      }
    }
  }
});

function answer(response: ServerResponse, finish = true) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const item = { id: 'msg-fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Fixture answer', annotations: [] }] };
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Fixture answer' },
    ...(finish ? [
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp-fixture', status: 'completed', output: [item] } },
    ] : []),
  ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
  if (finish) response.end();
}

test('saved reasoning reaches model requests and survives restart, retries and corrections', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-reasoning-'));
  t.mock.method(os, 'homedir', () => directory);
  syncBuiltinESMExports();
  const requests: string[] = [];
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = z.object({ reasoning: z.object({ effort: z.string() }), input: z.unknown().array() }).parse(JSON.parse(input));
    const change = z.object({ type: z.literal('configuration_update'), reasoning: z.object({ effort: z.string() }) });
    const changes = body.input.flatMap((item) => { const parsed = change.safeParse(item); return parsed.success ? [parsed.data] : []; });
    requests.push(changes.at(-1)?.reasoning.effort ?? body.reasoning.effort);
    if (requests.length === 1) {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Service temporarily unavailable' } }));
    } else answer(response, requests.length !== 3);
  });
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await server?.close();
    fixture.close(); fixture.closeAllConnections();
    t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_MODEL: 'gpt-6-sol', OPENAI_API_KEY: 'fixture-key',
    OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1` });
  server = await createServer(config);
  const headers = { 'x-halo-request': '1' };
  async function select(reasoning: string, id = config.model) {
    assert.ok(server);
    const response = await server.inject({ method: 'PUT', url: '/api/model', headers, payload: { id, reasoning } });
    assert.equal(response.statusCode, 200, response.body);
    return modelInfo.parse(response.json());
  }
  async function wait(id: string, check: (view: z.infer<typeof runView>) => boolean) {
    assert.ok(server);
    for (let attempt = 0; attempt < 180; attempt++) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      if (check(view)) return view;
      await setTimeout(25);
    }
    throw new Error(`Task did not reach expected state: ${(await server.inject({ url: `/api/runs/${id}` })).body}`);
  }
  const target = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
  async function submit(prompt: string) {
    assert.ok(server);
    return run.parse((await server.inject({ method: 'POST', url: `/api/threads/${target.id}/runs`, headers,
      payload: { key: randomUUID(), prompt } })).json());
  }
  assert.equal((await server.inject({ method: 'PUT', url: '/api/model', headers, payload: { id: config.model, reasoning: 'invented' } })).statusCode, 400);
  assert.equal((await server.inject({ method: 'PUT', url: '/api/model', headers, payload: { id: 'other-model', reasoning: 'high' } })).statusCode, 409);
  assert.equal((await select('high')).reasoning, 'high');
  const first = await submit('First task');
  await wait(first.id, (view) => view.run.status === 'retry_wait');
  await select('low');
  await server.close();
  server = await createServer(config);
  assert.equal(modelInfo.parse((await server.inject({ url: '/api/model' })).json()).reasoning, 'low');
  const db = new DatabaseSync(join(config.dataDir, 'app.sqlite'));
  db.prepare('UPDATE runs SET nextRetryAt = ? WHERE id = ?').run(Date.now() - 1, first.id);
  db.close();
  assert.equal((await wait(first.id, (view) => isTerminal(view.run.status))).run.status, 'succeeded');
  assert.deepEqual(requests, ['high', 'high']);
  const second = await submit('Second task');
  await wait(second.id, (view) => view.run.status === 'running' && requests.length === 3);
  await select('max');
  assert.equal((await submit('Correction')).id, second.id);
  assert.equal((await wait(second.id, (view) => isTerminal(view.run.status))).run.status, 'succeeded');
  const third = await submit('Third task');
  assert.equal((await wait(third.id, (view) => isTerminal(view.run.status))).run.status, 'succeeded');
  assert.deepEqual(requests, ['high', 'high', 'low', 'low', 'max']);
  const store = new Store(join(config.dataDir, 'app.sqlite'));
  try {
    store.setModelReasoning({ id: 'other-model', reasoning: 'low' });
    assert.equal(store.getModelReasoning(config.model), 'max');
    assert.equal(store.getModelReasoning('other-model'), 'low');
    assert.ok([...store.exportRecords()].some((entry) => entry.kind === 'modelSetting'
      && modelUpdate.parse(entry.value).reasoning === 'max'));
  } finally { store.close(); }
});
