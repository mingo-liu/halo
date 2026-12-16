import { configureModel } from './fixtures/model-settings.ts';
import { connectFixtureGitHub } from './fixtures/connectors.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';

import { history, isTerminal, run, runView, subagent, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const modelInput = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown(), name: z.string().optional() })) });

function answer(response: ServerResponse, text: string) {
  emit(response, { role: 'assistant', content: text }, 'stop');
}
function emit(response: ServerResponse, delta: object, finish: string) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ id: 'retry-model', object: 'chat.completion.chunk', created: 1, model: 'retry-model',
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`);
}
function call(response: ServerResponse, name: string, args: object) {
  emit(response, { role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls');
}
function fail(response: ServerResponse, status = 503, message = 'Service temporarily unavailable') {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: { message, type: 'api_error' } }));
}

async function fixture(t: TestContext, handle: (body: z.infer<typeof modelInput>, response: ServerResponse, index: number) => void) {
  let count = 0;
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    handle(modelInput.parse(JSON.parse(text)), response, count++);
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const root = await mkdtemp(join(tmpdir(), 'halo-execution-'));
  const dataDir = join(root, 'data');
  const config = readConfig({ HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_MAX_ACTIVE_RUNS: '1' });
  const state = { app: await createServer(config), config, dataDir, requests: () => count };
  await configureModel(state.app, { model: 'retry-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  await connectFixtureGitHub(t, state.app);
  t.after(async () => { await state.app.close(); model.close(); model.closeAllConnections(); await rm(root, { recursive: true, force: true }); });
  return state;
}
async function submit(state: Awaited<ReturnType<typeof fixture>>, prompt = '完成测试任务', threadId?: string) {
  const id = threadId ?? thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '执行测试' } })).json()).id;
  const response = await state.app.inject({ method: 'POST', url: `/api/threads/${id}/runs`, headers, payload: { key: randomUUID(), prompt } });
  assert.equal(response.statusCode, 202);
  return run.parse(response.json());
}
async function waitFor(state: Awaited<ReturnType<typeof fixture>>, id: string, check: (view: RunView) => boolean) {
  for (let count = 0; count < 240; count++) {
    const view = runView.parse((await state.app.inject({ url: `/api/runs/${id}` })).json());
    if (check(view)) return view;
    await setTimeout(25);
  }
  throw new Error(`Task ${id} did not reach expected execution state`);
}
function makeDue(state: Awaited<ReturnType<typeof fixture>>, id: string) {
  const db = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  try { db.prepare('UPDATE runs SET nextRetryAt = ? WHERE id = ?').run(Date.now() - 1, id); }
  finally { db.close(); }
}


const children = async (state: Awaited<ReturnType<typeof fixture>>, id: string) => subagent.array().parse((await state.app.inject({ url: `/api/threads/${id}/subagents` })).json());
async function until(check: () => Promise<boolean>) {
  for (let index = 0; index < 240; index++) { if (await check()) return; await setTimeout(25); }
  throw new Error('Expected subagent state did not arrive');
}

test('foreground delegation completes with concurrency one and isolated context', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    if (JSON.stringify(user?.content).includes('CHILD_FOREGROUND')) {
      assert.doesNotMatch(JSON.stringify(body.messages), /PRIVATE_PARENT_CONTEXT/);
      answer(response, '独立调研结论');
    } else if (body.messages.some((message) => message.role === 'tool')) {
      assert.match(JSON.stringify(body.messages), /独立调研结论/);
      answer(response, '已综合子代理结论');
    } else call(response, 'subagent', { mode: 'foreground', title: '前台调研', task: 'CHILD_FOREGROUND' });
  });
  const parent = await submit(state, 'PRIVATE_PARENT_CONTEXT');
  const done = await waitFor(state, parent.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.subagents.length, 1);
  assert.equal(done.subagents[0]?.status, 'succeeded');
  assert.ok(done.items.some((item) => item.kind === 'tool' && item.name === 'subagent' && item.state === 'done'));
  assert.equal(thread.array().parse((await state.app.inject({ url: '/api/threads' })).json()).length, 2);
});

test('background completion survives later conversation and delivers once after the active reply', { timeout: 15_000 }, async (t) => {
  let childResponse: ServerResponse | undefined;
  let followupResponse: ServerResponse | undefined;
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    if (JSON.stringify(user?.content).includes('CHILD_BACKGROUND')) childResponse = response;
    else if (JSON.stringify(user?.content).includes('FOLLOWUP')) followupResponse = response;
    else if (body.messages.some((message) => message.role === 'tool')) answer(response, '已安排后台调研，你可以继续聊天。');
    else call(response, 'subagent', { mode: 'background', title: '后台调研', task: 'CHILD_BACKGROUND' });
  });
  const parent = await submit(state);
  await waitFor(state, parent.id, (view) => view.run.status === 'succeeded');
  await until(async () => childResponse !== undefined);
  const job = (await children(state, parent.threadId))[0];
  assert.ok(job);
  const followup = await submit(state, 'FOLLOWUP', parent.threadId);
  await until(async () => followupResponse !== undefined);
  assert.ok(childResponse);
  answer(childResponse, '后台发现的重要结果');
  await waitFor(state, job.childRunId, (view) => view.run.status === 'succeeded');
  await setTimeout(500);
  assert.equal((await children(state, parent.threadId))[0]?.delivered, false);
  assert.ok(followupResponse);
  answer(followupResponse, '新的话题回答');
  await waitFor(state, followup.id, (view) => view.run.status === 'succeeded');
  await until(async () => Boolean((await children(state, parent.threadId))[0]?.delivered));
  let messages = history.parse((await state.app.inject({ url: `/api/threads/${parent.threadId}/messages` })).json()).items;
  const background = messages.filter((item) => item.kind === 'message' && item.backgroundTask);
  assert.equal(background.length, 1);
  assert.match(background[0]?.text ?? '', /后台发现的重要结果/);
  assert.ok(messages.findIndex((item) => item.kind === 'message' && item.text === '新的话题回答') < messages.indexOf(background[0]!));
  await state.app.close();
  const lostReceipt = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  try { lostReceipt.prepare('UPDATE subagents SET deliveredEntry = NULL WHERE id = ?').run(job.id); }
  finally { lostReceipt.close(); }
  state.app = await createServer(state.config);
  await setTimeout(400);
  messages = history.parse((await state.app.inject({ url: `/api/threads/${parent.threadId}/messages` })).json()).items;
  assert.equal(messages.filter((item) => item.kind === 'message' && item.backgroundTask).length, 1);
  assert.equal((await state.app.inject({ url: '/api/inbox' })).json().length, 1);
});

test('parent cancellation stops foreground children but leaves background children independent', { timeout: 15_000 }, async (t) => {
  for (const mode of ['foreground', 'background']) await t.test(mode, async (t) => {
    let childResponse: ServerResponse | undefined;
    const state = await fixture(t, (body, response) => {
      const user = body.messages.findLast((message) => message.role === 'user');
      if (JSON.stringify(user?.content).includes('CHILD_CANCEL')) childResponse = response;
      else if (body.messages.some((message) => message.role === 'tool')) answer(response, '任务已安排');
      else call(response, 'subagent', { mode, title: '取消测试', task: 'CHILD_CANCEL' });
    });
    const parent = await submit(state);
    await until(async () => childResponse !== undefined);
    const job = (await children(state, parent.threadId))[0]; assert.ok(job);
    await state.app.inject({ method: 'POST', url: `/api/runs/${parent.id}/cancel`, headers });
    if (mode === 'foreground') await waitFor(state, job.childRunId, (view) => view.run.status === 'cancelled');
    else {
      assert.ok(childResponse); answer(childResponse, '后台仍然完成');
      await waitFor(state, job.childRunId, (view) => view.run.status === 'succeeded');
    }
  });
});

test('subagent creation is durable, bounded, cannot nest and protects deletion while active', () => {
  const store = new Store(':memory:');
  try {
    const initial = store.createRun({ prompt: '父任务', requestKey: randomUUID(), trigger: 'manual' });
    store.dispatchAttempt(store.createAttempt(initial.id, 0), 1);
    const parent = store.getRun(initial.id)!;
    const draft = { mode: 'background', title: '独立调研', task: '任务快照' } as const;
    const child = store.createSubagent(parent, 100, draft);
    assert.equal(store.isSubagentThread(child.childThreadId), true);
    assert.equal(store.isSubagentThread(parent.threadId), false);
    assert.equal(store.isSubagentThread(store.getMainThread().id), false);
    assert.equal(store.isSubagentThread(randomUUID()), false);
    assert.equal(store.createSubagent(parent, 100, draft).id, child.id);
    assert.ok(store.toolReceipt(100));
    assert.throws(() => store.deleteThread(parent.threadId), /请先停止/);
    store.dispatchAttempt(store.createAttempt(child.childRunId, 0), 2);
    assert.throws(() => store.createSubagent(store.getRun(child.childRunId)!, 101, draft), /不能继续创建/);
    store.createSubagent(parent, 102, draft); store.createSubagent(parent, 103, draft);
    assert.throws(() => store.createSubagent(parent, 104, draft), /最多创建三个/);
    for (const run of store.activeRuns()) store.finishRun(run, 'cancelled', null);
    store.deleteThread(parent.threadId);
    assert.equal(store.isSubagentThread(child.childThreadId), false);
    assert.equal(store.allSubagents().length, 0);
    assert.equal(store.listRuns().length, 0);
    assert.equal(store.listThreads().length, 1);
  } finally { store.close(); }
});

test('background retry resumes after restart and manual retry delivers a new result', { timeout: 15_000 }, async (t) => {
  let childCalls = 0;
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    if (JSON.stringify(user?.content).includes('CHILD_RETRY')) {
      childCalls++;
      if (childCalls === 1) fail(response);
      else if (childCalls === 2) fail(response, 401, 'Invalid API key');
      else answer(response, '手动重试后的新结果');
    } else if (body.messages.some((message) => message.role === 'tool')) answer(response, '已安排');
    else call(response, 'subagent', { mode: 'background', title: '重试调研', task: 'CHILD_RETRY' });
  });
  const parent = await submit(state);
  await waitFor(state, parent.id, (view) => view.run.status === 'succeeded');
  const job = (await children(state, parent.threadId))[0]; assert.ok(job);
  await waitFor(state, job.childRunId, (view) => view.run.status === 'retry_wait');
  await state.app.close(); state.app = await createServer(state.config);
  makeDue(state, job.childRunId);
  await waitFor(state, job.childRunId, (view) => view.run.status === 'failed');
  await until(async () => Boolean((await children(state, parent.threadId))[0]?.delivered));
  const retryKey = randomUUID();
  const retried = await state.app.inject({ method: 'POST', url: `/api/runs/${job.childRunId}/retry`, headers, payload: { key: retryKey } });
  assert.equal(retried.statusCode, 202);
  const retry = run.parse(retried.json());
  await waitFor(state, retry.id, (view) => view.run.status === 'succeeded');
  await until(async () => Boolean((await children(state, parent.threadId))[0]?.delivered));
  const messages = history.parse((await state.app.inject({ url: `/api/threads/${parent.threadId}/messages` })).json()).items;
  assert.equal(messages.filter((item) => item.kind === 'message' && item.backgroundTask).length, 2);
  assert.match(messages.at(-1)?.text ?? '', /手动重试后的新结果/);
  const replay = await state.app.inject({ method: 'POST', url: `/api/runs/${job.childRunId}/retry`, headers, payload: { key: retryKey } });
  assert.equal(replay.statusCode, 202);
  assert.equal(run.parse(replay.json()).id, retry.id);
  assert.equal((await state.app.inject({ method: 'POST', url: `/api/runs/${job.childRunId}/retry`, headers, payload: { key: randomUUID() } })).statusCode, 409);
});

test('foreground approval survives restart and corrections cancel the old child', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    const tools = body.messages.filter((message) => message.role === 'tool');
    if (JSON.stringify(user?.content).includes('CHILD_APPROVAL')) {
      if (!tools.length) call(response, 'github__list_repositories', { page: 1 });
      else answer(response, '完成分析');
    } else if (JSON.stringify(user?.content).includes('CORRECTION')) answer(response, '已按新要求回答');
    else if (tools.length) answer(response, '结果已综合');
    else call(response, 'subagent', { mode: 'foreground', title: '审批调研', task: 'CHILD_APPROVAL' });
  });
  const parent = await submit(state);
  await until(async () => (await children(state, parent.threadId))[0]?.status === 'waiting_approval');
  const beforeRestart = (await children(state, parent.threadId))[0]; assert.ok(beforeRestart);
  await state.app.close();
  const lostMapping = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  try { lostMapping.prepare('UPDATE threads SET piId = NULL WHERE id = ?').run(beforeRestart.childThreadId); }
  finally { lostMapping.close(); }
  state.app = await createServer(state.config);
  const child = (await children(state, parent.threadId))[0]; assert.ok(child);
  const waiting = await waitFor(state, child.childRunId, (view) => view.run.status === 'waiting_approval');
  assert.equal(waiting.accessRequests.length, 1);
  const corrected = await submit(state, 'CORRECTION', parent.threadId);
  assert.equal(corrected.id, parent.id);
  await waitFor(state, parent.id, (view) => view.run.status === 'succeeded');
  const stopped = await waitFor(state, child.childRunId, (view) => view.run.status === 'cancelled');
  assert.equal(stopped.accessRequests[0]?.status, 'cancelled');
});

test('background approvals stay actionable after the parent completes and child tools cannot write', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    const tools = body.messages.filter((message) => message.role === 'tool');
    if (JSON.stringify(user?.content).includes('CHILD_BLOCKED')) {
      if (!tools.length) call(response, 'github__list_repositories', { page: 1 });
      else if (tools.length === 1) call(response, 'bash', { command: 'touch /should-never-run' });
      else { assert.match(JSON.stringify(tools.at(-1)), /not found|无权|unknown|Unknown|available/i); answer(response, '已说明无法访问'); }
    } else if (tools.length) answer(response, '已在后台处理');
    else call(response, 'subagent', { mode: 'background', title: '权限调研', task: 'CHILD_BLOCKED' });
  });
  const parent = await submit(state);
  await waitFor(state, parent.id, (view) => view.run.status === 'succeeded');
  await until(async () => (await children(state, parent.threadId))[0]?.status === 'waiting_approval');
  const job = (await children(state, parent.threadId))[0]; assert.ok(job);
  const waiting = await waitFor(state, job.childRunId, (view) => view.run.status === 'waiting_approval');
  const request = waiting.accessRequests[0]; assert.ok(request);
  const decision = await state.app.inject({ method: 'POST', url: `/api/access-requests/${request.id}/decision`, headers, payload: { decision: 'rejected' } });
  assert.equal(decision.statusCode, 200);
  await waitFor(state, job.childRunId, (view) => isTerminal(view.run.status));
  await until(async () => Boolean((await children(state, parent.threadId))[0]?.delivered));
});

test('children can read the delegated attachment snapshot and foreground reports appear with the parent', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (body, response) => {
    const user = body.messages.findLast((message) => message.role === 'user');
    const text = JSON.stringify(user?.content);
    const tools = body.messages.filter((message) => message.role === 'tool');
    if (text.includes('CHILD_ATTACHMENT')) {
      const id = /CHILD_ATTACHMENT ([a-f0-9-]{36})/.exec(text)?.[1]; assert.ok(id);
      if (tools.length === 0) call(response, 'read_attachment', { id, offset: 0 });
      else if (tools.length === 1) {
        assert.match(JSON.stringify(tools), /附件正文/);
        call(response, 'create_report', { title: '附件分析', markdown: '附件正文分析结果', sources: '' });
      } else answer(response, '附件已分析并保存报告');
    } else if (tools.length) answer(response, '已综合附件分析');
    else {
      const id = /id\\":\\"([a-f0-9-]{36})/.exec(text)?.[1]; assert.ok(id, text);
      call(response, 'subagent', { mode: 'foreground', title: '附件分析', task: `CHILD_ATTACHMENT ${id}` });
    }
  });
  const target = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '附件快照' } })).json());
  const response = await state.app.inject({ method: 'POST', url: `/api/threads/${target.id}/runs`, headers,
    payload: { key: randomUUID(), prompt: '分析附件', files: [{ name: 'source.txt', data: Buffer.from('附件正文').toString('base64') }] } });
  assert.equal(response.statusCode, 202);
  const parent = run.parse(response.json());
  const done = await waitFor(state, parent.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.artifacts.length, 1);
  assert.equal(done.artifacts[0]?.title, '附件分析');
});

test('late delivery of an earlier attempt cannot mark its new retry as delivered', () => {
  const store = new Store(':memory:');
  try {
    const parent = store.createRun({ prompt: '后台工作', requestKey: randomUUID(), trigger: 'manual' });
    store.dispatchAttempt(store.createAttempt(parent.id, 0), 1);
    const child = store.createSubagent(store.getRun(parent.id)!, 100, { mode: 'background', title: '调研', task: '快照' });
    store.finishRun(store.getRun(child.childRunId)!, 'failed', '旧错误');
    const retry = store.retryRun(child.childRunId, randomUUID(), 0);
    store.deliverSubagent(child.id, child.childRunId, 42);
    assert.equal(store.subagentForRun(retry.id)?.deliveredEntry, null);
    assert.equal(store.listInbox().length, 0);
  } finally { store.close(); }
});

test('demo mode supports both delegation modes without live model calls', { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-demo-subagents-'));
  const app = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace'), HALO_DEMO: '1' }));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  for (const mode of ['前台', '后台']) {
    const response = await app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: mode } });
    const target = thread.parse(response.json());
    const submitted = await app.inject({ method: 'POST', url: `/api/threads/${target.id}/runs`, headers, payload: { key: randomUUID(), prompt: `${mode}子代理调研 SQLite` } });
    const parent = run.parse(submitted.json());
    await until(async () => runView.parse((await app.inject({ url: `/api/runs/${parent.id}` })).json()).run.status === 'succeeded');
    await until(async () => subagent.array().parse((await app.inject({ url: `/api/threads/${target.id}/subagents` })).json())[0]?.status === 'succeeded');
  }
});
