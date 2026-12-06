import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createModels } from '@earendil-works/pi-ai/models';
import { customProviderInput } from '../packages/contracts/providers.ts';
import { modelProvider } from '../apps/server/models/provider.ts';

test('custom model uses configured credentials and streams chat completion text', async (t) => {
  let receivedModel: unknown;
  let receivedKey: unknown;
  let receivedBudget: unknown;
  const fixture = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let input = '';
    for await (const chunk of request) input += chunk;
    const body: unknown = JSON.parse(input);
    receivedModel = typeof body === 'object' && body !== null && 'model' in body ? body.model : undefined;
    receivedKey = request.headers.authorization;
    receivedBudget = typeof body === 'object' && body !== null
      ? ('max_tokens' in body ? body.max_tokens : 'max_completion_tokens' in body ? body.max_completion_tokens : undefined) : undefined;
    assert.equal(request.url, '/v1/chat/completions');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const delta of [{ role: 'assistant', content: '' }, { content: '你好，真实模型回复。' }]) {
      response.write('data: ' + JSON.stringify({
        id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'custom-model',
        choices: [{ index: 0, delta, finish_reason: null }],
      }) + '\n\n');
    }
    response.end('data: ' + JSON.stringify({
      id: 'chat-test', object: 'chat.completion.chunk', created: 1, model: 'custom-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
  });
  t.after(() => { fixture.close(); });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const config = customProviderInput.parse({ name: 'Fixture', modelIds: ['custom-model'], api: 'chat-completions',
    apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  const models = createModels();
  models.setProvider(modelProvider('fixture', config, { name: 'Saved key', async resolve() {
    return { auth: { apiKey: config.apiKey, baseUrl: config.baseUrl }, source: 'stored credential' };
  } }));
  const model = models.getModel('fixture', 'custom-model');
  assert.ok(model);
  const reply = await models.completeSimple(model, {
    messages: [{ role: 'user', content: '你好', timestamp: Date.now() }],
  });
  assert.equal(reply.stopReason, 'stop');
  assert.equal(reply.content.filter((part) => part.type === 'text').map((part) => part.text).join(''), '你好，真实模型回复。');
  assert.equal(receivedModel, 'custom-model');
  assert.equal(receivedKey, 'Bearer fixture-key');
  assert.equal(receivedBudget, 16_384);
});

test('model output budget is validated in the settings input without the former 4096 token cap', () => {
  const config = customProviderInput.parse({ name: 'Fixture', modelIds: ['custom-model'], api: 'chat-completions',
    apiKey: 'fixture-key', baseUrl: 'https://fixture.invalid/v1', maxTokens: 24576 });
  const provider = modelProvider('fixture', config, { name: 'Saved key', async resolve() { return undefined; } });
  assert.equal(provider.getModels()[0]?.maxTokens, 24_576);
  assert.throws(() => customProviderInput.parse({ ...config, maxTokens: 0 }));
});
