import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { isTerminal, run, runView, thread } from '../packages/contracts/index.ts';

test('the main conversation delivers partial text before the model finishes, then commits one complete answer', { timeout: 15_000 }, async (t) => {
  const finish = Promise.withResolvers<void>();
  const first = '先输出结论。\n\n| 类型 | 租金 |\n| --- | ---: |\n';
  const rest = '| 一室户 | **2000 元** |\n';
  const fixture = createModelServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the model request. */ }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    function chunk(content: string, stop: boolean) {
      response.write(`data: ${JSON.stringify({
        id: 'chat-stream', object: 'chat.completion.chunk', created: 1, model: 'stream-model',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: stop ? 'stop' : null }],
      })}\n\n`);
    }
    chunk(first, false);
    await finish.promise;
    chunk(rest, true);
    response.end('data: [DONE]\n\n');
  });
  t.after(() => { finish.resolve(); fixture.close(); fixture.closeAllConnections(); });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const directory = await mkdtemp(join(tmpdir(), 'halo-stream-'));
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') }));
  await configureModel(server, { model: 'stream-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => { finish.resolve(); await server.close(); await rm(directory, { recursive: true, force: true }); });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
  const item = run.parse((await server.inject({
    method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
    payload: { key: randomUUID(), prompt: '输出租金表格' },
  })).json());
  const response = await fetch(`${base}/api/runs/${item.id}/events`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  let buffer = '';
  let sawPartial = false;
  let sawComplete = false;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += chunk.value;
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = event.split('\n').find((line) => line.startsWith('data: '));
      if (!data) continue;
      const view = runView.parse(JSON.parse(data.slice(6)));
      if (view.partial === first) {
        assert.equal(isTerminal(view.run.status), false);
        sawPartial = true;
        finish.resolve();
      }
      if (isTerminal(view.run.status)) {
        assert.equal(view.run.status, 'succeeded');
        assert.equal(view.partial, '');
        const answers = view.items.filter((entry) => entry.kind === 'message' && entry.role === 'assistant');
        assert.equal(answers.length, 1);
        assert.equal(answers[0]?.text, first + rest);
        sawComplete = true;
      }
    }
  }
  assert.ok(sawPartial, 'Must deliver content while the provider is still waiting to finish');
  assert.ok(sawComplete);
});

test('run SSE delivers cancellation promptly via runtime notifications and cleans up on close', { timeout: 15_000 }, async (t) => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const fixture = createModelServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume the model request. */ }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({
      id: 'chat-cancel', object: 'chat.completion.chunk', created: 1, model: 'stream-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: '正在处理…' }, finish_reason: null }],
    })}\n\n`);
    started.resolve();
    await release.promise;
    response.end('data: [DONE]\n\n');
  });
  t.after(() => { release.resolve(); fixture.close(); fixture.closeAllConnections(); });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const directory = await mkdtemp(join(tmpdir(), 'halo-stream-cancel-'));
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') }));
  await configureModel(server, { model: 'stream-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => { release.resolve(); await server.close(); await rm(directory, { recursive: true, force: true }); });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await server.inject({ url: '/api/threads/main' })).json());
  const item = run.parse((await server.inject({
    method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
    payload: { key: randomUUID(), prompt: '长任务' },
  })).json());

  // Open a second stream and close it early to ensure unsubscribing on disconnect is safe.
  const transient = new AbortController();
  const dropped = await fetch(`${base}/api/runs/${item.id}/events`, { signal: transient.signal });
  assert.equal(dropped.status, 200);
  transient.abort();
  await dropped.body?.cancel().catch(() => {});

  const response = await fetch(`${base}/api/runs/${item.id}/events`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  await started.promise;

  let buffer = '';
  let cancelledAt: number | null = null;
  let sawCancelRequested = false;
  let sawCancelled = false;
  let elapsedMs = Number.POSITIVE_INFINITY;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += chunk.value;
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = event.split('\n').find((line) => line.startsWith('data: '));
      if (!data) continue;
      const view = runView.parse(JSON.parse(data.slice(6)));
      if (cancelledAt === null && view.partial === '正在处理…') {
        cancelledAt = Date.now();
        const cancelResponse = await server.inject({ method: 'POST', url: `/api/runs/${item.id}/cancel`, headers });
        assert.equal(cancelResponse.statusCode, 202);
      }
      if (view.run.cancelRequested) sawCancelRequested = true;
      if (view.run.status === 'cancelled') {
        assert.notEqual(cancelledAt, null);
        elapsedMs = Date.now() - cancelledAt!;
        sawCancelled = true;
      }
    }
  }
  assert.ok(sawCancelRequested, 'Must deliver cancelRequested snapshot');
  assert.ok(sawCancelled, 'Must deliver terminal cancelled snapshot');
  assert.ok(elapsedMs < 1_500, `Expected event-driven cancellation update well under 2500ms fallback, got ${elapsedMs}ms`);
});

test('long runs show the final answer in SSE and GET and page back through every input once', { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-long-run-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const prompts = Array.from({ length: 241 }, (_, index) => `Input ${index}`);
  const threadId = store.getMainThread().id;
  try {
    for (const prompt of prompts) store.createRun({ threadId, trigger: 'manual', requestKey: randomUUID(), prompt });
  } finally { store.close(); }

  const server = await createServer(readConfig({ HALO_DATA_DIR: directory, HALO_WORKSPACE_DIR: join(directory, 'workspace'), HALO_DEMO: '1' }));
  t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }); });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const [item] = run.array().parse((await server.inject('/api/runs')).json());
  assert.ok(item);
  const url = `/api/runs/${item.id}`;
  const response = await fetch(`${base}${url}/events`, { signal: AbortSignal.timeout(15_000) });
  const final = (await response.text()).split('\n').findLast((line) => line.startsWith('data: '));
  assert.ok(final);
  const snapshot = runView.parse(JSON.parse(final.slice(6)));
  assert.equal(snapshot.run.status, 'succeeded');
  let page = runView.parse((await server.inject(url)).json());
  assert.deepEqual(snapshot.items, page.items);
  assert.equal(snapshot.cursor, page.cursor);
  assert.ok(page.cursor);
  const answer = page.items.at(-1);
  assert.ok(answer?.kind === 'message' && answer.role === 'assistant' && answer.text);

  const items = [...page.items];
  while (page.cursor) {
    const before: number = Number(page.cursor);
    page = runView.parse((await server.inject(`${url}?before=${before}`)).json());
    assert.ok(page.items.every((entry) => entry.id < before));
    assert.ok(page.cursor === null || Number(page.cursor) < before);
    items.unshift(...page.items);
  }
  assert.deepEqual(items.filter((entry) => entry.kind === 'message' && entry.role === 'user').map((entry) => entry.text), prompts);
  assert.deepEqual(runView.parse((await server.inject(`${url}?before=1`)).json()).items, []);
  assert.equal((await server.inject(`${url}?before=0`)).statusCode, 400);
});
