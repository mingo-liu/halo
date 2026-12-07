import { configureModel } from './fixtures/model-settings.ts';
import { ModelService } from '../apps/server/models/service.ts';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { customProviderInput } from '../packages/contracts/providers.ts';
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
import { modelProvider } from '../apps/server/models/provider.ts';
import { modelInfo, modelUpdate } from '../packages/contracts/model.ts';
import { isTerminal, run, runView, thread } from '../packages/contracts/index.ts';
import { Store } from '../apps/server/storage/store.ts';

test('model details use selected provider metadata and distinguish off from unsupported reasoning', async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-info-'));
  const store = new Store(':memory:');
  const service = new ModelService(store, readConfig({ HALO_DATA_DIR: directory }));
  t.after(async () => { await service.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(service.info(), { id: '', name: '尚未配置模型', reasoning: 'unavailable', levels: [] });
  const openai = { providerId: 'openai-native', modelId: 'gpt-6-sol' };
  assert.deepEqual(service.info(openai), { id: 'gpt-6-sol', providerId: 'openai-native', name: 'GPT-6 Sol',
    reasoning: 'off', levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] });
  assert.equal(service.info({ providerId: 'openai-native', modelId: 'gpt-4.1' }).reasoning, 'unavailable');
  const deepseek = { providerId: 'deepseek', modelId: 'deepseek-flash' };
  assert.deepEqual(service.info(deepseek).levels, ['off', 'low', 'high', 'max']);
  assert.equal(service.info(deepseek, 'max').reasoning, 'max');
  assert.equal(service.info(deepseek, 'medium').reasoning, 'off');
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
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data') });
  const server = await createServer(config);
  const selection = await configureModel(server, { model: 'custom-model', baseUrl: 'https://private.example/v1', apiKey: 'fixture-secret' });
  try {
    const response = await server.inject({ url: '/api/model' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(modelInfo.parse(response.json()), {
      id: 'custom-model', providerId: selection.providerId, name: 'custom-model', reasoning: 'unavailable', levels: [],
    });
    assert.doesNotMatch(response.body, /fixture-secret|private\.example|apiKey|baseUrl/);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/model', payload: { id: 'custom-model', providerId: selection.providerId, reasoning: 'high' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/model', headers: { 'x-halo-request': '1' }, payload: { id: 'custom-model', providerId: selection.providerId, reasoning: 'high' } })).statusCode, 400);
  } finally { await server.close(); }
});

test('DeepSeek selections are encoded in both provider APIs without live model calls', async () => {
  for (const api of ['responses', 'chat-completions']) {
    const config = customProviderInput.parse({ name: 'DeepSeek fixture', modelIds: ['deepseek-flash'], api,
      apiKey: 'fixture-key', baseUrl: 'https://api.deepseek.com' });
    const models = createModels();
    models.setProvider(modelProvider('fixture', config, { name: 'Saved key', async resolve() { return { auth: { apiKey: config.apiKey } }; } }));
    const model = models.getModel('fixture', 'deepseek-flash');
    assert.ok(model);
    for (const reasoning of getSupportedThinkingLevels(model)) {
      let payload: unknown;
      await models.completeSimple(model, { messages: [{ role: 'user', content: 'Fixture', timestamp: 1 }] }, {
        ...(reasoning === 'off' ? {} : { reasoning }),
        fetch: async (_url, init) => {
          assert.ok(init);
          assert.equal(typeof init?.body, 'string');
          payload = JSON.parse(String(init.body));
          const event = api === 'responses'
            ? { type: 'response.completed', response: { id: 'r', status: 'completed', output: [] } }
            : { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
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

test('ChatGPT connection checks use the saved effort and require a text reply', async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-chatgpt-check-'));
  const config = readConfig({ HALO_DATA_DIR: directory });
  const store = new Store(join(directory, 'app.sqlite'));
  const service = new ModelService(store, config);
  t.after(async () => { await service.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const selection = { providerId: 'openai-native', modelId: 'gpt-6.2-sol' };
  await service.credentials.modify(selection.providerId, async () => ({
    type: 'oauth', access: 'fixture-token', refresh: 'fixture-refresh', expires: Date.now() + 3600000,
  }));
  store.writeModelData('chatgpt-models', JSON.stringify([{ slug: selection.modelId, display_name: 'Fixture GPT', visibility: 'list' }]));
  store.setModelReasoning({ id: service.reasoningKey(selection), reasoning: 'medium' });
  let textReply = false;
  const requests: (string | undefined)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    const body = z.object({ reasoning: z.object({ effort: z.string() }).optional() }).parse(JSON.parse(String(options?.body)));
    requests.push(body.reasoning?.effort);
    const item = { id: 'msg-fixture', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    const events = [
      ...(textReply ? [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'OK' },
        { type: 'response.output_item.done', output_index: 0, item },
      ] : []),
      { type: 'response.completed', response: { id: 'resp-fixture', status: 'completed', output: textReply ? [item] : [] } },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(service.test(selection), /模型测试失败/);
  assert.equal(store.modelData(`tested:${selection.providerId}`), undefined);
  textReply = true;
  assert.deepEqual(await service.test(selection), { ok: true });
  assert.deepEqual(requests, ['medium', 'medium']);
});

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
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data') });
  server = await createServer(config);
  const selection = await configureModel(server, { model: 'gpt-6-sol', api: 'responses',
    baseUrl: `http://127.0.0.1:${address.port}/v1` });
  const headers = { 'x-halo-request': '1' };
  async function select(reasoning: string, id = 'gpt-6-sol') {
    assert.ok(server);
    const response = await server.inject({ method: 'PUT', url: '/api/model', headers, payload: { id, providerId: selection.providerId, reasoning } });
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
  assert.equal((await server.inject({ method: 'PUT', url: '/api/model', headers, payload: { id: 'gpt-6-sol', reasoning: 'invented' } })).statusCode, 400);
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
    assert.equal(store.getModelReasoning(`${selection.providerId}/gpt-6-sol`), 'max');
    assert.equal(store.getModelReasoning('other-model'), 'low');
    assert.ok([...store.exportRecords()].some((entry) => entry.kind === 'modelSetting'
      && modelUpdate.parse(entry.value).reasoning === 'max'));
  } finally { store.close(); }
});
