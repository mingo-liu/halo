import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { history, isTerminal, run, runView, thread } from '../packages/contracts/index.ts';

test('built-in coding tools write, read, edit and execute local files, including after restart', { timeout: 20_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'halo-coding-')));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  const workspace = join(dir, '.halo', 'workspace');
  const relativePath = 'output/bubble-sort.mjs';
  const path = join(workspace, relativePath);
  const dataDir = join(dir, 'data');
  const protectedFile = join(dataDir, 'sandbox-test-secret.txt');
  const secret = randomUUID();
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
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
    { name: 'read', arguments: { path: protectedFile } },
    { name: 'bash', arguments: { command: `node ${quote(relativePath)} && (cat ${quote(protectedFile)} || true)`, timeout: 5 } },
  ];
  const staleReply = '本次会话没有 write 或 bash 工具。';
  let executed = 0;
  let saveInstructions = '';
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
    assert.ok(system.includes(`"cwd":${JSON.stringify(workspace)}`));
    const hasStaleReply = body.messages.some((message) => message.role === 'assistant' && String(message.content).includes(staleReply));
    if (hasStaleReply) saveInstructions = system;
    const lastUser = body.messages.findLastIndex((message) => message.role === 'user');
    const outputs = body.messages.slice(lastUser + 1).filter((message) => message.role === 'tool');
    if (outputs.length === 2) assert.match(String(outputs.at(-1)?.content), /function bubbleSort/);
    if (outputs.length === 4) assert.match(String(outputs.at(-1)?.content), /1,2,4,5,8/);
    if (outputs.length >= 5) assert.ok(!String(outputs.at(-1)?.content).includes(secret), 'The tool must not return the protected file contents');
    if (outputs.length === 6) {
      assert.match(String(outputs.at(-1)?.content), /1,2,4,5,8/);
      executed += 1;
    }
    const step = hasStaleReply ? steps[outputs.length] : undefined;
    const delta = step ? { role: 'assistant', tool_calls: [{
      index: 0, id: randomUUID(), type: 'function',
      function: { name: step.name, arguments: JSON.stringify(step.arguments) },
    }] } : { role: 'assistant', content: hasStaleReply ? `已保存并运行：${path}` : staleReply };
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
  const config = readConfig({ HALO_DATA_DIR: dataDir });
  server = await createServer(config);
  await writeFile(protectedFile, secret);
  await configureModel(server, { model: 'coding-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  assert.ok((await stat(workspace)).isDirectory(), 'Startup must create the default workspace');
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '本地代码' } })).json());
  const earlier = await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
    payload: { key: randomUUID(), prompt: '现在能把我的代码保存到工作目录吗？' } });
  assert.equal(earlier.statusCode, 202, earlier.body);
  const earlierEvents = await server.inject(`/api/runs/${run.parse(earlier.json()).id}/events`);
  assert.match(earlierEvents.body, /本次会话没有 write 或 bash 工具/);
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
        assert.deepEqual(tools.map((entry) => [entry.name, entry.state]), steps.map((step, index) => [step.name, index === 4 ? 'error' : 'done']));
        assert.ok(!tools[4]?.text.includes(secret), 'read must not return the protected file contents');
        assert.match(tools[5]?.text ?? '', /1,2,4,5,8/, 'The second bash call must execute inside the workspace');
        assert.ok(!tools[5]?.text.includes(secret), 'bash must not return the protected file contents');
        const shell = tools.find((entry) => entry.name === 'bash');
        assert.equal(shell?.shell?.command, steps[3]?.arguments.command);
        assert.equal(shell?.shell?.cwd, workspace);
        assert.equal(shell?.shell?.exitCode, 0);
        assert.match(shell?.text ?? '', /1,2,4,5,8/);
        assert.equal(shell?.arguments?.command, steps[3]?.arguments.command);
        const saved = history.parse((await server.inject({ url: `/api/threads/${created.id}/messages` })).json());
        assert.ok(saved.items.some((entry) => entry.kind === 'tool' && entry.name === 'bash'
          && entry.shell?.cwd === workspace && entry.shell.exitCode === 0));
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
  assert.match(saveInstructions, /Tool availability can change between turns/);
  assert.match(saveInstructions, /When asked to save source code or another regular file locally, use write/);
  assert.equal(await readFile(protectedFile, 'utf8'), secret);
});

test('shell details stream live and retain failed exit codes and bounded output after restart', { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-shell-details-'));
  const command = `node -e "console.log('stdout-start'); setTimeout(() => { console.log('x'.repeat(70000)); console.error('stderr-end'); process.exitCode = 7; }, 1200)"`;
  let requests = 0;
  const model = createModelServer(async (request, response) => {
    for await (const _ of request) { /* Consume the provider request. */ }
    const first = requests++ === 0;
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'shell-details', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command }) } }] } : { role: 'assistant', content: '命令返回了错误。' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'shell-details', object: 'chat.completion.chunk', created: 1, model: 'shell-model',
      choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({ HALO_DATA_DIR: dir });
  let app = await createServer(config);
  await configureModel(app, { model: 'shell-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => { await app.close(); model.close(); model.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  const headers = { 'x-halo-request': '1' };
  const created = thread.parse((await app.inject({ url: '/api/threads/main' })).json());
  const item = run.parse((await app.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
    payload: { prompt: '运行命令并显示错误', key: randomUUID() } })).json());
  const events = await app.inject({ url: `/api/runs/${item.id}/events` });
  const snapshots = events.body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => runView.parse(JSON.parse(line.slice(6))));
  assert.ok(snapshots.some((view) => view.items.some((entry) => entry.kind === 'tool' && entry.state === 'running'
    && entry.shell?.command === command && entry.shell.cwd && entry.text.includes('stdout-start'))));
  const done = snapshots.at(-1);
  assert.ok(done && isTerminal(done.run.status));
  const shell = done.items.find((entry) => entry.kind === 'tool' && entry.name === 'bash');
  assert.ok(shell?.kind === 'tool');
  assert.equal(shell.state, 'error');
  assert.equal(shell.shell?.exitCode, 7);
  assert.equal(shell.shell?.command, command);
  assert.match(shell.text, /stderr-end/);
  assert.equal(shell.outputTruncated, true);
  assert.ok(shell.text.length <= 53000);
  assert.ok(shell.shell?.fullOutputPath);
  await app.close();
  const storage = await openNodeSqliteStorage(join(dir, 'pi.sqlite'));
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, BACKGROUND_CONTEXT);
  try {
    const chats = await storage.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT);
    const chat = chats.items[0];
    assert.ok(chat);
    const conversation = await harness.conversation(chat.id, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    await conversation.commit(async (tx) => {
      for (let i = 0; i < 58; i++) await tx.appendEntry(chat.id, { kind: 'halo.padding', data: {} });
    }, BACKGROUND_CONTEXT);
  } finally { await harness.close(BACKGROUND_CONTEXT); }
  app = await createServer(config);
  const saved = history.parse((await app.inject({ url: `/api/threads/${created.id}/messages` })).json());
  const reopened = saved.items.find((entry) => entry.kind === 'tool' && entry.callId === shell.callId);
  assert.deepEqual(reopened, shell);
});
