import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { coreInstructions } from '../apps/server/agent/instructions.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { run, runView, thread } from '../packages/contracts/index.ts';

test('each task receives the current local date and weekday, including after midnight in the same conversation', async (t) => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'Asia/Singapore';
  t.after(() => {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-24T16:30:00Z') });
  const systems: string[] = [];
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) }).parse(JSON.parse(input));
    systems.push(body.messages.filter(({ role }) => role === 'system').map(({ content }) => String(content)).join('\n'));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({
      id: 'chat-time', object: 'chat.completion.chunk', created: 1, model: 'custom-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: '收到当前时间。' }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const directory = await mkdtemp(join(tmpdir(), 'halo-clock-'));
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') }));
  await configureModel(server, { model: 'custom-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => {
    await server.close();
    fixture.close();
    await rm(directory, { recursive: true, force: true });
  });
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '时间上下文' } })).json());
  for (let day = 0; day < 2; day += 1) {
    t.mock.timers.setTime(Date.parse('2026-11-24T16:30:00Z') + day * 86_400_000);
    const submitted = await server.inject({
      method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
      payload: { key: randomUUID(), prompt: '今天是星期几？' },
    });
    assert.equal(submitted.statusCode, 202);
    const item = run.parse(submitted.json());
    let succeeded = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${item.id}` })).json());
      assert.notEqual(view.run.status, 'failed');
      if (view.run.status === 'succeeded') { succeeded = true; break; }
      await setTimeout(50);
    }
    assert.ok(succeeded, 'Task should complete with the model fixture');
  }
  assert.equal(systems.length, 2);
  const boundary = '\n\n## Task context\n';
  const prefixes = systems.map((system) => system.split(boundary)[0]);
  assert.equal(prefixes[0], prefixes[1]);
  assert.ok(prefixes[0]?.includes(coreInstructions));
  assert.doesNotMatch(prefixes[0] ?? '', /Asia\/Singapore|2026-11-2/);
  assert.match(systems[0] ?? '', /Asia\/Singapore/);
  assert.match(systems[0] ?? '', /2026年11月25日星期三/);
  assert.match(systems[0] ?? '', /2026-11-24T16:30:00\.000Z/);
  assert.match(systems[1] ?? '', /2026年11月26日星期四/);
  assert.doesNotMatch(systems[1] ?? '', /2026年11月25日星期三/);
});
