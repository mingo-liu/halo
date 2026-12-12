import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createProvider } from '@earendil-works/pi-ai/models';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import type { Credential, Provider } from '@earendil-works/pi-ai';
import { readConfig } from '../apps/server/config.ts';
import { ModelService } from '../apps/server/models/service.ts';
import { ModelCatalogStore } from '../apps/server/models/catalog-store.ts';
import { Store } from '../apps/server/storage/store.ts';
import { createServer } from '../apps/server/http.ts';
import { modelInfo } from '../packages/contracts/model.ts';
import { authSession, availableModel, providerCatalog } from '../packages/contracts/providers.ts';

async function setup(t: TestContext, providers?: Provider[], env: NodeJS.ProcessEnv = {}) {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-connections-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const config = readConfig({ ...env, HALO_DATA_DIR: directory });
  const service = new ModelService(store, config, providers);
  t.after(async () => { await service.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store, service, config };
}
const model = { id: 'fixture', name: 'Fixture', api: 'openai-responses', provider: 'fixture-provider', baseUrl: 'https://fixture.invalid/v1',
  input: ['text' as const], reasoning: false, contextWindow: 32768, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
function fixtureProvider(refresh = async (credential: Extract<Credential, { type: 'oauth' }>) => credential) {
  return createProvider({ id: 'fixture-provider', name: 'Fixture provider', models: [model], api: openAIResponsesApi(),
    auth: {
      apiKey: { name: 'Key', async login(interaction) { return { type: 'api_key', key: await interaction.prompt({ type: 'secret', message: 'Key' }) }; },
        async resolve({ credential }) { return { auth: { apiKey: credential?.key ?? 'ambient-key' }, source: credential ? 'stored credential' : 'environment' }; } },
      oauth: { name: 'Fixture subscription', isSubscription: true,
        async login(interaction) {
          interaction.notify({ type: 'info', message: 'Information', links: [{ url: 'https://fixture.invalid/docs' }] });
          interaction.notify({ type: 'auth_url', url: 'https://fixture.invalid/authorize' });
          interaction.notify({ type: 'device_code', verificationUri: 'https://fixture.invalid/device', userCode: 'ABC-123' });
          interaction.notify({ type: 'progress', message: 'Waiting' });
          const mode = await interaction.prompt({ type: 'select', message: 'Choose', options: [{ id: 'browser', label: 'Browser' }] });
          assert.equal(mode, 'browser');
          await interaction.prompt({ type: 'text', message: 'Account' });
          await interaction.prompt({ type: 'manual_code', message: 'Callback' });
          return { type: 'oauth', access: 'fixture-access-secret', refresh: 'fixture-refresh-secret', expires: Date.now() + 3600000, providerField: 'preserved' };
        }, refresh, async toAuth(credential) { return { apiKey: credential.access }; },
      },
    },
  });
}
async function until<T>(read: () => T, check: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) { const value = read(); if (check(value)) return value; await setTimeout(5); }
  throw new Error('Expected state was not reached');
}

test('all built-in providers are discoverable without a startup key, with permitted auth methods', async (t) => {
  const { service } = await setup(t);
  const catalog = providerCatalog.parse(await service.catalog());
  assert.equal(catalog.providers.length, 43);
  assert.equal(catalog.defaults.chat, null);
  assert.ok(catalog.providers.find((provider) => provider.id === 'deepseek')?.methods.some((method) => method.type === 'api_key'));
  assert.deepEqual(catalog.providers.find((provider) => provider.id === 'anthropic')?.methods.map((method) => method.type), ['api_key']);
  assert.equal(catalog.providers.filter((provider) => provider.methods.some((method) => method.type === 'oauth')).length, 8);
  assert.ok(catalog.providers.find((provider) => provider.id === 'openai-native')?.methods.some((method) => method.subscription));
  assert.ok(catalog.providers.find((provider) => provider.id === 'openrouter')?.methods.every((method) => !method.subscription));
  assert.equal(catalog.providers.find((provider) => provider.id === 'typesafe')?.modelCount, 0);
  assert.throws(() => service.startLogin('anthropic', 'oauth', {}));
});

test('process and startup environment credentials never configure providers or defaults', async (t) => {
  const names = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GROQ_API_KEY',
    'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) process.env[name] = 'ignored-environment-secret';
  t.after(() => { for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const { service, config } = await setup(t, undefined, { OPENAI_API_KEY: 'ignored-startup-secret',
    OPENAI_BASE_URL: 'https://api.deepseek.com/v1', HALO_MODEL: 'deepseek-flash' });
  const catalog = providerCatalog.parse(await service.catalog());
  assert.equal(catalog.providers.length, 43);
  assert.ok(catalog.providers.every((provider) => provider.status === 'unconfigured'));
  assert.deepEqual(catalog.defaults, { chat: null, tools: null });
  assert.equal(await service.models.getAuth('deepseek'), undefined);
  assert.equal(await service.models.getAuth('openai-native'), undefined);
  assert.deepEqual(await service.listModels('deepseek'), []);
  assert.deepEqual(await service.credentials.list(), []);
  assert.doesNotMatch(JSON.stringify({ catalog, config }), /ignored-environment|ignored-startup|environmentProviderId|apiKey|baseUrl/);
  const started = service.startLogin('deepseek', 'api_key', {});
  const prompt = await until(() => service.sessions.get(started.id), (session) => session.prompt !== null);
  service.sessions.answer(started.id, prompt.prompt!.id, 'settings-only-secret');
  assert.equal((await until(() => service.sessions.get(started.id), (session) => session.status !== 'pending')).status, 'succeeded');
  assert.equal((await service.models.getAuth('deepseek'))?.auth.apiKey, 'settings-only-secret');
  assert.equal((await service.catalog()).providers.find((provider) => provider.id === 'deepseek')?.source, 'stored credential');
  await service.disconnect('deepseek');
  assert.equal(await service.models.getAuth('deepseek'), undefined);

});

test('saved API keys protect active jobs, persist across restart and disconnect without ambient fallback', async (t) => {
  const provider = fixtureProvider();
  const { service, store, config } = await setup(t, [provider]);
  assert.equal(await service.models.getAuth(provider.id), undefined);
  await service.credentials.replace(provider.id, { type: 'api_key', key: 'saved-secret' }, () => undefined);
  await service.setDefaults({ chat: { providerId: provider.id, modelId: 'fixture' }, tools: null });
  const run = store.createRun({ prompt: 'Settings task', requestKey: randomUUID(), trigger: 'manual' });
  assert.throws(() => service.startLogin(provider.id, 'api_key', {}), /活跃任务/);
  await assert.rejects(service.disconnect(provider.id), /活跃任务/);
  const reopened = new ModelService(store, config, [provider]);
  try { assert.equal((await reopened.models.getAuth(provider.id))?.auth.apiKey, 'saved-secret'); }
  finally { await reopened.close(); }
  store.finishRun(run, 'cancelled', null);
  await service.disconnect(provider.id);
  assert.equal(service.defaults().chat, null);
  assert.equal(await service.models.getAuth(provider.id), undefined);
  assert.equal((await service.catalog()).providers[0]?.status, 'unconfigured');
});

test('retired environment selections keep task history intact and require a new settings selection', async (t) => {
  const { store, config } = await setup(t);
  const old = { chat: { providerId: 'openai', modelId: 'old-model' }, tools: null };
  store.writeModelData('defaults', JSON.stringify(old));
  const run = store.createRun({ prompt: 'Historical task', requestKey: randomUUID(), trigger: 'manual' });
  const reopened = new ModelService(store, config);
  try {
    assert.deepEqual(reopened.defaults(), { chat: null, tools: null });
    assert.deepEqual(store.runModel(run.id), old);
    assert.deepEqual(reopened.selectionForRun(run), old);
    assert.equal(reopened.info(old.chat).name, 'old-model');
    assert.throws(() => reopened.model(old.chat), /模型已不可用/);
    assert.equal(store.modelData('defaults'), JSON.stringify(old));
  } finally { await reopened.close(); }
});

test('generic login covers every prompt and event, hides secrets, and persists after reopening', async (t) => {
  const provider = fixtureProvider();
  const { service, store, config, directory } = await setup(t, [provider]);
  const started = service.startLogin(provider.id, 'oauth', {});
  assert.throws(() => service.startLogin(provider.id, 'oauth', {}), /完成或取消/);
  for (const [type, answer] of [['select', 'browser'], ['text', 'Account'], ['manual_code', 'callback-secret']] as const) {
    const current = await until(() => service.sessions.get(started.id), (session) => session.prompt?.value.type === type);
    if (type === 'select') {
      assert.deepEqual(current.events.map((event) => event.type), ['info', 'auth_url', 'device_code', 'progress']);
      assert.throws(() => service.sessions.answer(started.id, current.prompt!.id, 'invalid'));
    }
    service.sessions.answer(started.id, current.prompt!.id, answer);
  }
  const done = await until(() => service.sessions.get(started.id), (session) => session.status !== 'pending');
  assert.equal(done.status, 'succeeded');
  assert.doesNotMatch(JSON.stringify(done), /fixture-access|fixture-refresh|callback-secret/);
  assert.doesNotMatch(JSON.stringify(await service.catalog()), /fixture-access|fixture-refresh|providerField/);
  assert.doesNotMatch(String(store.modelData(`credential:${provider.id}`)), /fixture-access|fixture-refresh/);
  assert.doesNotMatch((await readFile(join(directory, 'app.sqlite-wal'))).toString(), /fixture-access-secret/);
  const reopened = new ModelService(store, config, [provider]);
  try {
    const credential = await reopened.credentials.read(provider.id);
    assert.ok(credential?.type === 'oauth');
    assert.equal(credential.providerField, 'preserved');
    assert.equal((await reopened.models.getAuth(provider.id))?.auth.apiKey, 'fixture-access-secret');
  } finally { await reopened.close(); }
});

test('API keys use the same wizard, reject empty secrets and cancelled prompts cannot write credentials', async (t) => {
  const provider = fixtureProvider();
  const { service } = await setup(t, [provider]);
  const started = service.startLogin(provider.id, 'api_key', {});
  const prompt = await until(() => service.sessions.get(started.id), (session) => session.prompt !== null);
  assert.throws(() => service.sessions.answer(started.id, prompt.prompt!.id, ''));
  service.sessions.cancel(started.id);
  assert.throws(() => service.sessions.answer(started.id, prompt.prompt!.id, 'should-not-be-saved'));
  await setTimeout(5);
  assert.equal(await service.credentials.read(provider.id), undefined);
  const next = service.startLogin(provider.id, 'api_key', {});
  const second = await until(() => service.sessions.get(next.id), (session) => session.prompt !== null);
  service.sessions.answer(next.id, second.prompt!.id, 'stored-api-secret');
  assert.equal((await until(() => service.sessions.get(next.id), (session) => session.status !== 'pending')).status, 'succeeded');
  assert.equal((await service.models.getAuth(provider.id))?.auth.apiKey, 'stored-api-secret');
});

test('parallel requests serialize rotated-token refresh and failed OAuth never falls back to a paid API key', async (t) => {
  let refreshes = 0;
  const provider = fixtureProvider(async (credential) => {
    refreshes++; await setTimeout(20);
    return { ...credential, access: 'new-access', refresh: 'rotated-refresh', expires: Date.now() + 3600000 };
  });
  const { service } = await setup(t, [provider]);
  await service.credentials.modify(provider.id, async () => ({ type: 'oauth', access: 'expired', refresh: 'old-refresh', expires: 0 }));
  const results = await Promise.all(Array.from({ length: 10 }, () => service.models.getAuth(provider.id)));
  assert.equal(refreshes, 1);
  assert.ok(results.every((result) => result?.auth.apiKey === 'new-access'));
  const refreshed = await service.credentials.read(provider.id);
  assert.ok(refreshed?.type === 'oauth');
  assert.equal(refreshed.refresh, 'rotated-refresh');
  const failing = fixtureProvider(async () => { throw new Error('provider-secret-must-not-leak'); });
  // Reuse the encrypted durable store so this instance exercises the same active credential.
  service.models.setProvider(failing);
  await service.credentials.modify(provider.id, async () => ({ type: 'oauth', access: 'expired', refresh: 'old', expires: 0 }));
  await assert.rejects(service.models.getAuth(provider.id));
  assert.equal((await service.credentials.read(provider.id))?.type, 'oauth');
});

test('model defaults, child inheritance and tool model stay pinned across changes and restart', async (t) => {
  const { service, store, config } = await setup(t);
  const first = await service.createCustom({ name: 'First', baseUrl: 'http://127.0.0.1:1/v1', api: 'chat-completions', modelIds: ['first'], apiKey: 'first-secret' });
  const second = await service.createCustom({ name: 'Second', baseUrl: 'http://127.0.0.1:2/v1', api: 'responses', modelIds: ['second'], apiKey: 'second-secret' });
  const a = { providerId: first.id, modelId: 'first' }; const b = { providerId: second.id, modelId: 'second' };
  await service.setChatDefault(a);
  assert.equal((await service.listModels(first.id))[0]?.toolCompatible, false);
  await assert.rejects(service.setToolDefault(a), /不支持此原生工具/);
  await assert.rejects(service.setDefaults({ chat: a, tools: a }), /不支持此原生工具/);
  assert.deepEqual(service.defaults(), { chat: a, tools: null });
  await service.setToolDefault(b);
  const parent = store.createRun({ prompt: 'Parent', requestKey: randomUUID(), trigger: 'manual' });
  store.createAttempt(parent.id, 0);
  await service.setChatDefault(b);
  await service.setToolDefault(null);
  const child = store.createSubagent(store.getRun(parent.id)!, 11, { title: 'Child', task: 'Do research', mode: 'background' });
  assert.deepEqual(store.runModel(child.childRunId), { chat: a, tools: b });
  assert.throws(() => service.startLogin(first.id, 'api_key', {}), /活跃任务/);
  await assert.rejects(service.disconnect(first.id), /活跃任务/);
  const next = store.createRun({ prompt: 'Next', requestKey: randomUUID(), trigger: 'manual' });
  assert.deepEqual(service.selectionForRun(next), { chat: b, tools: null });
  const reopened = new ModelService(store, config);
  try {
    assert.deepEqual(reopened.selectionForRun(parent), { chat: a, tools: b });
    const toolConfig = await reopened.toolConfig(parent);
    assert.equal(toolConfig.openai.baseUrl, 'http://127.0.0.1:2/v1');
    assert.equal(toolConfig.openai.apiKey, 'second-secret');
    await reopened.setDefaults({ chat: a, tools: null });
    const unsupported = store.createRun({ prompt: 'Unsupported tool', requestKey: randomUUID(), trigger: 'manual' });
    await assert.rejects(reopened.toolConfig(unsupported), /不支持此原生工具/);
  } finally { await reopened.close(); }
});

test('provider APIs allow first-run setup, protect mutations and never disclose stored credentials', async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-provider-api-'));
  t.mock.method(os, 'homedir', () => directory); syncBuiltinESMExports();
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data') }));
  t.after(async () => { await server.close(); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(directory, { recursive: true, force: true }); });
  assert.equal((await server.inject('/health')).statusCode, 200);
  assert.equal(providerCatalog.parse((await server.inject('/api/providers')).json()).providers.length, 43);
  const headers = { 'x-halo-request': '1' };
  assert.equal((await server.inject({ method: 'POST', url: '/api/providers/custom', payload: {} })).statusCode, 403);
  assert.equal((await server.inject({ method: 'POST', url: '/api/providers/custom', headers, payload: { name: 'Unsafe', baseUrl: 'http://remote.invalid/v1', api: 'responses', modelIds: ['x'] } })).statusCode, 400);
  assert.equal((await server.inject({ method: 'POST', url: '/api/providers/custom', headers, payload: { name: 'Duplicates', baseUrl: 'http://127.0.0.1/v1', api: 'responses', modelIds: ['x', 'x'] } })).statusCode, 400);
  const created = await server.inject({ method: 'POST', url: '/api/providers/custom', headers, payload: { name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', api: 'responses', modelIds: ['test', 'alternate'], apiKey: 'private-key-never-returned' } });
  assert.equal(created.statusCode, 201);
  const id = created.json().id;
  const catalog = await server.inject('/api/providers');
  assert.doesNotMatch(catalog.body, /private-key-never-returned/);
  const original = { providerId: id, modelId: 'test' };
  const alternate = { providerId: id, modelId: 'alternate' };
  assert.equal((await server.inject({ method: 'PUT', url: '/api/providers/defaults', headers, payload: { chat: original, tools: original } })).statusCode, 200);
  const switchModel = (payload: typeof alternate, requestHeaders?: typeof headers) =>
    server.inject({ method: 'PATCH', url: '/api/providers/defaults', headers: requestHeaders, payload });
  assert.equal((await switchModel(alternate)).statusCode, 403);
  assert.equal((await switchModel({ ...alternate, modelId: 'missing' }, headers)).statusCode, 400);
  assert.deepEqual((await server.inject('/api/providers/defaults')).json(), { chat: original, tools: original });
  const switched = await switchModel(alternate, headers);
  assert.equal(switched.statusCode, 200);
  assert.equal(modelInfo.parse(switched.json()).id, alternate.modelId);
  assert.deepEqual((await server.inject('/api/providers/defaults')).json(), { chat: alternate, tools: original });
  assert.deepEqual((await server.inject('/api/model')).json(), switched.json());

  const url = '/api/providers/defaults/tools';
  const setTools = (payload: object) => server.inject({ method: 'PUT', url, headers, payload });
  assert.equal((await server.inject({ method: 'PUT', url, payload: { tools: null } })).statusCode, 403);
  assert.equal((await setTools({ tools: { ...original, modelId: 'missing' } })).statusCode, 400);
  assert.equal((await setTools({ chat: original, tools: null })).statusCode, 400);
  assert.deepEqual((await server.inject('/api/providers/defaults')).json(), { chat: alternate, tools: original });
  assert.deepEqual((await setTools({ tools: null })).json(), { chat: alternate, tools: null });
  assert.deepEqual((await setTools({ tools: alternate })).json(), { chat: alternate, tools: alternate });
  await switchModel(original, headers);
  assert.deepEqual((await server.inject('/api/providers/defaults')).json(), { chat: original, tools: alternate });
  const models = availableModel.array().parse((await server.inject(`/api/providers/${id}/models`)).json());
  assert.equal(models[0]?.toolCompatible, true);
  assert.equal((await server.inject({ method: 'DELETE', url: `/api/providers/${id}`, headers })).statusCode, 200);
  assert.equal(providerCatalog.parse((await server.inject('/api/providers')).json()).defaults.chat, null);
  assert.equal((await server.inject('/api/model')).statusCode, 200);
  assert.equal((await server.inject({ method: 'POST', url: '/api/providers/anthropic/auth', headers, payload: { type: 'oauth', values: {} } })).statusCode, 400);
  const started = await server.inject({ method: 'POST', url: '/api/providers/deepseek/auth', headers, payload: { type: 'api_key', values: {} } });
  assert.equal(started.statusCode, 201);
  const session = authSession.parse(started.json());
  assert.equal((await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } })).statusCode, 409);
  assert.equal((await server.inject({ method: 'DELETE', url: `/api/provider-auth/${session.id}`, headers })).statusCode, 200);
});

test('disconnect suppresses ambient credentials and durable chat catalogs survive reopening', async (t) => {
  const provider = fixtureProvider();
  const { service, store, directory } = await setup(t, [provider]);
  await service.credentials.modify(provider.id, async () => ({ type: 'api_key', key: 'saved-secret' }));
  assert.ok(await service.models.checkAuth(provider.id));
  await service.disconnect(provider.id);
  assert.equal(await service.models.checkAuth(provider.id), undefined);
  assert.equal(await service.models.getAuth(provider.id), undefined);
  const catalogs = new ModelCatalogStore(store, directory);
  await catalogs.write(provider.id, { models: [model], checkedAt: 123, etag: 'fixture-etag' });
  const restored = await new ModelCatalogStore(store, directory).read(provider.id);
  assert.equal(restored?.models[0]?.id, model.id);
  assert.equal(restored?.etag, 'fixture-etag');
  await catalogs.delete(provider.id);
  assert.equal(await catalogs.read(provider.id), undefined);
});

test('ChatGPT model picker uses the account catalog including newly released models and preserves it offline', async (t) => {
  const { service, store, config } = await setup(t);
  assert.deepEqual(await service.listModels('openai-native'), []);
  await service.credentials.modify('openai-native', async () => ({ type: 'oauth', access: 'account-token', refresh: 'refresh', expires: Date.now() + 3600000, clientId: 'client' }));
  const requests = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), 'https://api.openai.com/v1/models');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer account-token');
    return Response.json({ models: [{ slug: 'account-only-new-model', display_name: 'Account model', visibility: 'list' }, { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hidden' }] });
  });
  const models = await service.listModels('openai-native');
  assert.deepEqual(models.map((model) => model.id), ['account-only-new-model']);
  assert.equal(models[0]?.toolCompatible, false);
  await assert.rejects(service.setToolDefault({ providerId: 'openai-native', modelId: 'account-only-new-model' }), /订阅连接/);
  await service.setDefaults({ chat: { providerId: 'openai-native', modelId: 'account-only-new-model' }, tools: null });
  const restored = new ModelService(store, config);
  try { assert.deepEqual((await restored.listModels('openai-native')).map((model) => model.id), ['account-only-new-model']); }
  finally { await restored.close(); }
  assert.equal(requests.mock.callCount(), 1);
  assert.deepEqual((await service.refresh('openai-native')).map((model) => model.id), ['account-only-new-model']);
  assert.equal(requests.mock.callCount(), 2);
});

test('initial ChatGPT catalog loading can retry failures and caches a valid empty catalog', async (t) => {
  const { service } = await setup(t);
  await service.credentials.modify('openai-native', async () => ({ type: 'oauth', access: 'account-token', refresh: 'refresh', expires: Date.now() + 3600000, clientId: 'client' }));
  let fail = true;
  const requests = t.mock.method(globalThis, 'fetch', async () => fail
    ? Response.json({ error: 'fixture failure' }, { status: 503 }) : Response.json({ models: [] }));
  await assert.rejects(service.listModels('openai-native'), /无法获取 ChatGPT/);
  assert.equal((await service.credentials.read('openai-native'))?.type, 'oauth');
  fail = false;
  assert.deepEqual(await service.listModels('openai-native'), []);
  assert.deepEqual(await service.listModels('openai-native'), []);
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(service.defaults().chat, null);
});

test('OpenAI runtime alias preserves subscription request rules and tool-call IDs', async (t) => {
  const { service, store } = await setup(t);
  await service.credentials.modify('openai-native', async () => ({ type: 'oauth', access: 'account-token', refresh: 'refresh', expires: Date.now() + 3600000, clientId: 'client' }));
  store.writeModelData('chatgpt-models', JSON.stringify([{ slug: 'gpt-6-sol', display_name: 'ChatGPT fixture', visibility: 'list' }]));
  const selected = service.model({ providerId: 'openai-native', modelId: 'gpt-6-sol' });
  let requestBody: Record<string, unknown> = {};
  const response = await service.models.completeSimple(selected, { messages: [
    { role: 'user', content: 'Fixture', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call_fixture|fc_fixture', name: 'fixture_tool', arguments: {} }], api: 'openai-responses', provider: 'openai-native', model: 'gpt-6-sol', timestamp: 2, stopReason: 'toolUse',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: 'toolResult', toolCallId: 'call_fixture|fc_fixture', toolName: 'fixture_tool', content: [{ type: 'text', text: 'Result' }], isError: false, timestamp: 3 },
  ] }, { reasoning: 'high', maxTokens: 256, temperature: .5, cacheRetention: 'long',
    fetch: async (_url, init) => {
      requestBody = JSON.parse(String(init?.body));
      return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { id: 'response-fixture', status: 'completed', output: [] } }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  assert.equal(response.provider, 'openai-native');
  assert.equal(requestBody.store, false); assert.equal(requestBody.stream, true);
  for (const field of ['max_output_tokens', 'temperature', 'prompt_cache_options', 'prompt_cache_retention']) assert.equal(requestBody[field], undefined, field);
  const serialized = JSON.stringify(requestBody.input);
  assert.match(serialized, /"call_id":"call_fixture"/);
  assert.doesNotMatch(serialized, /call_fixture_fc_fixture|configuration_update/);
});

test('pending login sessions stream prompt snapshots without requiring a long-running HTTP mutation', async (t) => {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-provider-stream-'));
  t.mock.method(os, 'homedir', () => directory); syncBuiltinESMExports();
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data') }));
  await server.listen({ port: 0, host: '127.0.0.1' });
  const address = server.server.address(); assert.ok(address && typeof address === 'object');
  t.after(async () => { await server.close(); t.mock.restoreAll(); syncBuiltinESMExports(); await rm(directory, { recursive: true, force: true }); });
  const headers = { 'x-halo-request': '1' };
  const session = authSession.parse((await server.inject({ method: 'POST', url: '/api/providers/deepseek/auth', headers, payload: { type: 'api_key', values: {} } })).json());
  const response = await fetch(`http://127.0.0.1:${address.port}/api/provider-auth/${session.id}/events`);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const reader = response.body!.getReader();
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value);
  assert.match(text, /event: snapshot/);
  assert.match(text, /"type":"secret"/);
  assert.doesNotMatch(text, /access_token|refresh_token/);
  await reader.cancel();
  await server.inject({ method: 'DELETE', url: `/api/provider-auth/${session.id}`, headers });
});

test('provider status uses side-effect-free auth checks and demo mode cannot invoke real models', async (t) => {
  const fixture = fixtureProvider();
  let resolutions = 0;
  const provider: Provider = { ...fixture, auth: { apiKey: {
    name: 'Ambient credentials', async check() { return { type: 'api_key', source: 'Ambient profile' }; },
    async resolve() { resolutions++; throw new Error('Request-time credential exchange must not run from Settings'); },
  } } };
  const { service, store, directory } = await setup(t, [provider]);
  const catalog = await service.catalog();
  assert.equal(catalog.providers[0]?.status, 'unconfigured');
  await service.credentials.modify(provider.id, async () => ({ type: 'api_key', key: 'saved-secret' }));
  assert.equal((await service.catalog()).providers[0]?.status, 'configured');
  assert.equal(resolutions, 0);
  const demo = new ModelService(store, readConfig({ HALO_DATA_DIR: directory, HALO_DEMO: '1' }), [provider]);
  try {
    await assert.rejects(demo.test({ providerId: provider.id, modelId: model.id }), /演示模式/);
    assert.throws(() => demo.startLogin(provider.id, 'api_key', {}), /演示模式/);
    await assert.rejects(demo.setDefaults({ chat: { providerId: provider.id, modelId: model.id }, tools: null }), /演示模式/);
    await assert.rejects(demo.setToolDefault(null), /演示模式/);
    assert.equal(demo.defaults().chat?.providerId, 'faux');
    assert.equal(resolutions, 0);
  } finally { await demo.close(); }
});
