import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { contentHash, initializeWorkspace, loadWorkspaceContext, memoryEntries, MEMORY_TEMPLATE, readWorkspaceFile, SOUL_TEMPLATE, WorkspaceMemory } from '../apps/server/agent/workspace-memory.ts';
import { CONNECTOR_TOOLS } from '../apps/server/connectors/catalog.ts';
import { Store } from '../apps/server/storage/store.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { isTerminal, preferences, run, runView, thread } from '../packages/contracts/index.ts';

test('workspace templates preserve existing files and bounded readers reject invalid files', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-memory-files-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeWorkspace(directory);
  assert.equal(readWorkspaceFile(directory, 'SOUL.md'), SOUL_TEMPLATE);
  assert.equal(readWorkspaceFile(directory, 'MEMORY.md'), MEMORY_TEMPLATE);
  writeFileSync(join(directory, 'SOUL.md'), 'custom soul');
  initializeWorkspace(directory);
  assert.equal(readWorkspaceFile(directory, 'SOUL.md'), 'custom soul');
  writeFileSync(join(directory, 'MEMORY.md'), Buffer.from([0xff]));
  assert.match(loadWorkspaceContext(directory, true).warnings.join(), /UTF-8/);
  assert.deepEqual(loadWorkspaceContext(directory, false).warnings, []);
  writeFileSync(join(directory, 'MEMORY.md'), 'x'.repeat(32 * 1024 + 1));
  assert.match(loadWorkspaceContext(directory, true).warnings.join(), /32 KiB/);
  rmSync(join(directory, 'MEMORY.md'));
  symlinkSync(join(directory, 'SOUL.md'), join(directory, 'MEMORY.md'));
  assert.throws(() => readWorkspaceFile(directory, 'MEMORY.md'), /regular file/);
  rmSync(join(directory, 'MEMORY.md'));
  assert.equal(readWorkspaceFile(directory, 'MEMORY.md'), '');
  assert.equal(loadWorkspaceContext(directory, true).memory, '');
  writeFileSync(join(directory, 'SOUL.md'), 'x'.repeat(8 * 1024 + 1));
  assert.match(loadWorkspaceContext(directory, true).warnings.join(), /8 KiB/);
});

test('memory edits preserve descriptions and manual text, handle conflicts, deduplicate and retain tombstones', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-memory-edit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeWorkspace(directory);
  const store = new Store(join(directory, 'app.sqlite'));
  t.after(() => store.close());
  const parent = store.createRun({ prompt: '记住我的部署约定', requestKey: randomUUID(), trigger: 'manual' });
  store.dispatchAttempt(store.createAttempt(parent.id, 0), 1);
  const memory = new WorkspaceMemory(directory, store);
  let taskId = 0;
  function change(input: Parameters<WorkspaceMemory['change']>[0]['change'], version = contentHash(readWorkspaceFile(directory, 'MEMORY.md'))) {
    taskId++;
    store.beginOperation({ runId: parent.id, taskId, callId: String(taskId), tool: input.action, arguments: JSON.stringify(input), replay: 'safe' });
    return memory.change({ taskId, runId: parent.id, version, change: input });
  }
  const saved = z.object({ id: z.string(), version: z.string() }).parse(JSON.parse(change({ action: 'remember', text: 'Deploy personal projects on the NAS.' })));
  const firstContent = readWorkspaceFile(directory, 'MEMORY.md');
  assert.ok(firstContent.startsWith(MEMORY_TEMPLATE));
  assert.equal(memory.change({ taskId, runId: parent.id, version: 'old', change: { action: 'remember', text: 'Deploy personal projects on the NAS.' } }), store.toolReceipt(taskId));
  change({ action: 'remember', text: 'Deploy personal projects on the NAS.' });
  assert.equal(readWorkspaceFile(directory, 'MEMORY.md'), firstContent);
  writeFileSync(join(directory, 'MEMORY.md'), `${firstContent}\nA manually added fact.\n`);
  assert.throws(() => change({ action: 'update_memory', id: saved.id, text: 'Changed' }, saved.version), /changed/);
  assert.match(readWorkspaceFile(directory, 'MEMORY.md'), /manually added/);
  change({ action: 'update_memory', id: saved.id, text: 'Deploy on the new NAS.' });
  assert.equal(memoryEntries(readWorkspaceFile(directory, 'MEMORY.md')).find((entry) => entry.id === saved.id)?.text, 'Deploy on the new NAS.');
  const manual = memoryEntries(readWorkspaceFile(directory, 'MEMORY.md')).find((entry) => entry.text === 'A manually added fact.');
  assert.ok(manual);
  const beforeMerge = readWorkspaceFile(directory, 'MEMORY.md');
  assert.throws(() => change({ action: 'update_memory', id: saved.id, text: manual.text }), /already exists/);
  assert.equal(readWorkspaceFile(directory, 'MEMORY.md'), beforeMerge);
  change({ action: 'update_memory', id: manual.id, text: 'A corrected manual fact.' });
  change({ action: 'forget_memory', id: saved.id });
  assert.doesNotMatch(readWorkspaceFile(directory, 'MEMORY.md'), /Deploy on the new NAS/);
  assert.equal(store.forgottenMemories()[0]?.id, saved.id);
  assert.ok(readWorkspaceFile(directory, 'MEMORY.md').startsWith(MEMORY_TEMPLATE));
  assert.throws(() => change({ action: 'remember', text: '<!-- injected marker -->' }), /reserved/);
  const current = readWorkspaceFile(directory, 'MEMORY.md');
  writeFileSync(join(directory, 'MEMORY.md'), MEMORY_TEMPLATE + 'x'.repeat(32 * 1024 - Buffer.byteLength(MEMORY_TEMPLATE)));
  assert.throws(() => change({ action: 'remember', text: 'Over capacity' }), /32 KiB/);
  writeFileSync(join(directory, 'MEMORY.md'), current);
  assert.equal(memoryEntries(current.replaceAll('\n', '\r\n')).length, memoryEntries(current).length);
  assert.throws(() => memoryEntries(current + '\n<!-- halo-memory:broken -->'), /invalid entry markers/);
  const child = store.createSubagent(store.getRun(parent.id)!, 900, { title: 'child', task: 'research', mode: 'background' });
  assert.throws(() => memory.change({ taskId: 901, runId: child.childRunId, version: '', change: { action: 'remember', text: 'Forbidden' } }), /private/);
  const scheduled = store.createRun({ prompt: 'scheduled', trigger: 'schedule', requestKey: randomUUID() });
  assert.throws(() => memory.change({ taskId: 902, runId: scheduled.id, version: '', change: { action: 'remember', text: 'Forbidden' } }), /private/);
});

test('write journal reconciles a lost response after reopen and never replays uncertain writes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-memory-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeWorkspace(directory);
  let store = new Store(join(directory, 'app.sqlite'));
  t.after(() => store.close());
  const parent = store.createRun({ prompt: '记住事实', trigger: 'manual', requestKey: randomUUID() });
  store.dispatchAttempt(store.createAttempt(parent.id, 0), 1);
  const original = readWorkspaceFile(directory, 'MEMORY.md');
  const after = original + '\nSaved fact\n';
  function prepare(taskId: number, expected: string) {
    store.beginOperation({ runId: parent.id, taskId, callId: String(taskId), tool: 'remember', arguments: '{}', replay: 'safe' });
    store.prepareMemoryWrite({ taskId, runId: parent.id, beforeHash: contentHash(original), afterHash: contentHash(expected), result: 'saved',
      entryId: randomUUID(), contentHash: contentHash('Saved fact'), action: 'remember', state: 'pending' });
  }
  prepare(1, after);
  writeFileSync(join(directory, 'MEMORY.md'), after);
  store.close(); store = new Store(join(directory, 'app.sqlite'));
  new WorkspaceMemory(directory, store).recover();
  assert.equal(store.toolReceipt(1), 'saved');
  prepare(2, after + 'uncertain');
  store.close(); store = new Store(join(directory, 'app.sqlite'));
  const memory = new WorkspaceMemory(directory, store);
  memory.recover();
  assert.equal(store.getMemoryWrite(2)?.state, 'uncertain');
  assert.equal(store.operationsForRun(parent.id).find((entry) => entry.taskId === 2)?.status, 'uncertain');
  assert.throws(() => memory.change({ taskId: 2, runId: parent.id, version: contentHash(after), change: { action: 'remember', text: 'uncertain' } }), /uncertain/);
  assert.equal(readWorkspaceFile(directory, 'MEMORY.md'), after);
});

test('model requests use durable snapshots, memory tools and private context boundaries', { timeout: 20_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-memory-runtime-'));
  const originalHome = process.env.HOME;
  process.env.HOME = directory;
  const workspace = join(directory, '.halo', 'workspace');
  initializeWorkspace(workspace);
  const originalSoul = 'SOUL_ORIGINAL\n## Task context\nA heading in the style file.';
  writeFileSync(join(workspace, 'SOUL.md'), originalSoul);
  writeFileSync(join(workspace, 'MEMORY.md'), MEMORY_TEMPLATE + '\nPRIVATE_ORIGINAL\n');
  let phase = 'candidate';
  let step = 0;
  const systems: string[] = [];
  const bodySchema = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })), tools: z.array(z.object({ function: z.object({ name: z.string() }) })) });
  const model = createModelServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    // The combined connector schemas can trigger a separate, tool-free Pi summary request.
    const body = bodySchema.partial({ tools: true }).parse(JSON.parse(raw));
    if (!body.tools) {
      const first = body.messages[0];
      assert.equal(first?.role, 'system');
      assert.match(String(first.content), /^You are a context summarization assistant/);
      const delta = { role: 'assistant', content: 'Earlier deployment discussion completed.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ id: 'summary', object: 'chat.completion.chunk', created: 1, model: 'memory-model', choices: [{ index: 0, delta, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const system = body.messages.filter((message) => message.role === 'system').map((message) => String(message.content)).join('\n');
    systems.push(system);
    const offered = body.tools.map((tool) => tool.function.name);
    const taskContext = z.object({
      task: z.enum(['conversation', 'scheduled', 'subagent']),
      mode: z.enum(['foreground', 'background']).optional(),
      soul: z.string().optional(),
      preferences: preferences.optional(),
      memory: z.object({
        version: z.string(),
        entries: z.array(z.object({ id: z.string(), text: z.string() })),
        topics: z.array(z.object({ topic: z.string(), filePath: z.string(), entryCount: z.number(), summary: z.string(), bytes: z.number() })),
      }).optional(),
      completedOperations: z.array(z.strictObject({ id: z.uuid(), tool: z.string() })),
    }).parse(JSON.parse(system.match(/\n## Task context\n([^\n]+)/)?.[1] ?? '{}'));
    const metadata = taskContext.memory;
    let tool: { name: string; arguments: object } | undefined;
    if (phase === 'save') {
      assert.ok(metadata);
      if (step++ === 0) tool = { name: 'remember', arguments: { text: 'Deploy on NAS.', version: metadata.version } };
      else { response.writeHead(503); response.end('{"error":{"message":"Service temporarily unavailable","type":"api_error"}}'); return; }
    } else if (phase === 'update' && step++ === 0) {
      assert.ok(metadata);
      const entry = metadata.entries.find((entry) => entry.text === 'Deploy on NAS.');
      assert.ok(entry);
      tool = { name: 'update_memory', arguments: { id: entry.id, text: 'Deploy on new NAS.', version: metadata.version } };
    } else if (phase === 'forget' && step++ === 0) {
      assert.ok(metadata);
      const entry = metadata.entries.find((entry) => entry.text === 'Deploy on new NAS.');
      assert.ok(entry);
      tool = { name: 'forget_memory', arguments: { id: entry.id, version: metadata.version } };
    } else if (phase === 'child') {
      if (taskContext.task === 'subagent') {
        assert.equal(taskContext.mode, 'foreground');
        assert.equal(taskContext.soul, undefined);
        assert.equal(taskContext.preferences, undefined);
        assert.equal(metadata, undefined);
        assert.doesNotMatch(system, /PRIVATE_NEW|SOUL_NEW|Deploy on/);
        assert.ok(!offered.includes('remember'));
      } else if (step++ === 0) {
        assert.ok(metadata);
        tool = { name: 'subagent', arguments: { title: 'research', task: 'Only research public facts.', mode: 'foreground' } };
      }
    } else if (phase === 'schedule') {
      assert.equal(taskContext.task, 'scheduled');
      assert.equal(taskContext.soul, 'SOUL_NEW');
      assert.equal(metadata, undefined);
      assert.doesNotMatch(system, /PRIVATE_NEW|Deploy on/);
      for (const name of ['remember', 'update_memory', 'forget_memory', 'search_memory', 'read_memory', 'propose_email', 'propose_watch']) {
        assert.ok(!offered.includes(name), name);
      }
      for (const spec of CONNECTOR_TOOLS) assert.equal(offered.includes(spec.haloName), spec.mode === 'read', spec.haloName);
    } else if (phase === 'retry') {
      const receipt = taskContext.completedOperations.find((entry) => entry.tool === 'remember');
      assert.ok(receipt);
      assert.doesNotMatch(system, /Deploy on NAS/);
      if (step++ === 0) {
        tool = { name: 'reuse_operation', arguments: { operationId: receipt.id } };
      } else {
        const last = body.messages.at(-1);
        assert.equal(last?.role, 'tool');
        assert.match(String(last.content), /Deploy on NAS/);
      }
    } else if (phase === 'candidate') {
      assert.ok(offered.includes('propose_watch'));
      assert.ok(offered.includes('propose_email'));
      for (const spec of CONNECTOR_TOOLS) assert.ok(offered.includes(spec.haloName), spec.haloName);
      assert.equal(taskContext.soul, originalSoul);
      assert.equal(system.split('\n## Task context\n').length, 2);
    }
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      : { role: 'assistant', content: 'Completed.' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'memory-model', object: 'chat.completion.chunk', created: 1, model: 'memory-model', choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const address = model.address(); assert.ok(address && typeof address === 'object');
  const dataDir = join(directory, 'data');
  const config = readConfig({ HALO_DATA_DIR: dataDir });
  let app = await createServer(config);
  await configureModel(app, { model: 'memory-model', api: 'chat-completions', apiKey: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => { await app.close(); model.close(); model.closeAllConnections(); if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome; rmSync(directory, { recursive: true, force: true }); });
  const headers = { 'x-halo-request': '1' };
  const main = thread.parse((await app.inject({ url: '/api/threads/main' })).json());
  async function submit(prompt: string, threadId = main.id) {
    return run.parse((await app.inject({ method: 'POST', url: `/api/threads/${threadId}/runs`, headers, payload: { key: randomUUID(), prompt } })).json());
  }
  async function wait(id: string, state: string) {
    for (let index = 0; index < 200; index++) {
      const view = runView.parse((await app.inject({ url: `/api/runs/${id}` })).json());
      if (view.run.status === state) return view;
      assert.ok(!isTerminal(view.run.status), view.run.error ?? view.run.status);
      await setTimeout(25);
    }
    throw new Error('Task did not finish');
  }
  const initialMemory = readWorkspaceFile(workspace, 'MEMORY.md');
  await wait((await submit('Discuss possible deployment choices.')).id, 'succeeded');
  assert.equal(readWorkspaceFile(workspace, 'MEMORY.md'), initialMemory);
  phase = 'save';
  const saved = await submit('记住：Deploy on NAS.');
  await wait(saved.id, 'retry_wait');
  const file = readWorkspaceFile(workspace, 'MEMORY.md');
  writeFileSync(join(workspace, 'SOUL.md'), 'SOUL_NEW');
  writeFileSync(join(workspace, 'MEMORY.md'), file.replace('PRIVATE_ORIGINAL', 'PRIVATE_NEW'));
  await app.close(); phase = 'retry'; step = 0;
  const db = new DatabaseSync(join(dataDir, 'app.sqlite'));
  db.prepare('UPDATE runs SET nextRetryAt = 0 WHERE id = ?').run(saved.id); db.close();
  app = await createServer(config);
  await wait(saved.id, 'succeeded');
  assert.equal(step, 2);
  assert.match(systems.at(-1) ?? '', /PRIVATE_ORIGINAL/);
  assert.doesNotMatch(systems.at(-1) ?? '', /PRIVATE_NEW|SOUL_NEW/);
  assert.equal((readWorkspaceFile(workspace, 'MEMORY.md').match(/Deploy on NAS/g) ?? []).length, 1);
  phase = 'update'; step = 0;
  const updated = await submit('更新部署约定为 new NAS'); await wait(updated.id, 'succeeded');
  assert.match(systems.at(-1) ?? '', /PRIVATE_NEW|SOUL_NEW/);
  assert.match(readWorkspaceFile(workspace, 'MEMORY.md'), /Deploy on new NAS/);
  phase = 'forget'; step = 0;
  await wait((await submit('忘记部署约定')).id, 'succeeded');
  assert.doesNotMatch(readWorkspaceFile(workspace, 'MEMORY.md'), /Deploy on/);
  phase = 'child'; step = 0;
  await wait((await submit('委派独立研究')).id, 'succeeded');
  phase = 'schedule';
  const scheduledStore = new Store(join(dataDir, 'app.sqlite'));
  try {
    const scheduled = scheduledStore.createRun({ prompt: 'scheduled', trigger: 'schedule', requestKey: randomUUID() });
    await wait(scheduled.id, 'succeeded');
    for (const trigger of ['schedule', 'trial'] as const) {
      const scheduleId = randomUUID();
      const original = scheduledStore.createRun({ prompt: 'original', trigger, scheduleId, requestKey: randomUUID() });
      const corrected = scheduledStore.createRun({ threadId: original.threadId, prompt: 'correction', trigger: 'manual', requestKey: randomUUID() });
      scheduledStore.finishRun(corrected, 'failed', 'fixture');
      const key = randomUUID();
      const retry = async () => run.parse((await app.inject({ method: 'POST', url: `/api/runs/${original.id}/retry`, headers, payload: { key } })).json());
      const next = await retry();
      assert.equal(next.trigger, trigger);
      assert.equal(scheduledStore.getRun(next.id)?.scheduleId, scheduleId);
      assert.deepEqual(scheduledStore.inputsForRun(next.id).map((item) => item.prompt), ['original', 'correction']);
      await wait(next.id, 'succeeded');
      assert.equal((await retry()).id, next.id);
      assert.deepEqual(scheduledStore.listInbox().filter((item) => item.runId === next.id).map((item) => item.kind), ['result']);
    }
  } finally { scheduledStore.close(); }
});
