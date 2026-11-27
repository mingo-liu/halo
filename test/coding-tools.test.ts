import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { run, runView, thread } from '../packages/contracts/index.ts';

test('built-in coding tools write, read, edit and execute local files, including after restart', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-coding-'));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  const workspace = join(dir, '.halo', 'workspace');
  const relativePath = 'output/bubble-sort.mjs';
  const path = join(workspace, relativePath);
  const source = `function bubbleSort(values) {
  const result = [...values];
  for (let end = result.length - 1; end > 0; end -= 1) {
    for (let index = 0; index < end; index += 1) {
      if (result[index] > result[index + 1]) {
        [result[index], result[index + 1]] = [result[index + 1], result[index]];
      }
    }
  }
  return result;
}
console.log(bubbleSort([3, 1, 2]).join(','));
`;
  const steps = [
    { name: 'write', arguments: { path: relativePath, content: source } },
    { name: 'read', arguments: { path } },
    { name: 'edit', arguments: { path: relativePath, edits: [{ oldText: '[3, 1, 2]', newText: '[5, 1, 4, 2, 8]' }] } },
    { name: 'bash', arguments: { command: `node '${relativePath.replaceAll("'", "'\\''")}'`, timeout: 5 } },
  ];
  let executed = 0;
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = z.object({
      tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
      messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
    }).parse(JSON.parse(input));
    const offered = body.tools.map((tool) => tool.function.name);
    for (const step of steps) assert.ok(offered.includes(step.name), `${step.name} must be offered to the model`);
    const system = body.messages.filter((message) => message.role === 'system').map((message) => String(message.content)).join('\n');
    assert.ok(system.includes(`当前工作目录：${workspace}`));
    assert.ok(!system.includes('外部写入只提供覆盖 Halo 笔记的工具'));
    const lastUser = body.messages.findLastIndex((message) => message.role === 'user');
    const outputs = body.messages.slice(lastUser + 1).filter((message) => message.role === 'tool');
    if (outputs.length === 2) assert.match(String(outputs.at(-1)?.content), /function bubbleSort/);
    if (outputs.length === 4) {
      assert.match(String(outputs.at(-1)?.content), /1,2,4,5,8/);
      executed += 1;
    }
    const step = steps[outputs.length];
    const delta = step ? { role: 'assistant', tool_calls: [{
      index: 0, id: randomUUID(), type: 'function',
      function: { name: step.name, arguments: JSON.stringify(step.arguments) },
    }] } : { role: 'assistant', content: `已保存并运行：${path}` };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({
      id: 'coding-tools', object: 'chat.completion.chunk', created: 1, model: 'coding-model',
      choices: [{ index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }],
    })}\n\ndata: [DONE]\n\n`);
  });
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    if (server) await server.close();
    fixture.close();
    fixture.closeAllConnections();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({
    HALO_DATA_DIR: join(dir, 'data'), HALO_MODEL: 'coding-model', HALO_MODEL_API: 'chat-completions',
    OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
  });
  server = await createServer(config);
  assert.ok((await stat(workspace)).isDirectory(), 'Startup must create the default workspace');
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '本地代码' } })).json());
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const submitted: { statusCode: number; body: string; json(): unknown } = await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
      payload: { key: randomUUID(), prompt: '写冒泡排序并保存、读取、修改和运行。' } });
    assert.equal(submitted.statusCode, 202, submitted.body);
    const item = run.parse(submitted.json());
    let completed = false;
    for (let poll = 0; poll < 150; poll += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${item.id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Task failed');
      if (view.run.status === 'succeeded') {
        const tools = view.items.filter((entry) => entry.kind === 'tool');
        assert.deepEqual(tools.map((entry) => [entry.name, entry.state]), steps.map((step) => [step.name, 'done']));
        completed = true;
        break;
      }
      await setTimeout(40);
    }
    assert.ok(completed, 'Coding task must complete');
    assert.equal(await readFile(path, 'utf8'), source.replace('[3, 1, 2]', '[5, 1, 4, 2, 8]'));
    if (attempt === 0) {
      await server.close();
      server = undefined;
      server = await createServer(config);
    }
  }
  assert.equal(executed, 2);
});
