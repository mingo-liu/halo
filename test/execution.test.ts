import { configureModel } from './fixtures/model-settings.ts';
import { connectFixtureGitHub } from './fixtures/connectors.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { EXECUTION_BUDGET_MS, replayPolicy, retryDelay, transientFailure } from '../apps/server/agent/execution-policy.ts';
import { isTerminal, run, runView, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const modelInput = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });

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
  const directory = await mkdtemp(join(tmpdir(), 'halo-execution-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  const dataDir = join(directory, 'data');
  const workspace = join(directory, '.halo', 'workspace');
  const config = readConfig({ HALO_DATA_DIR: dataDir, HALO_MAX_ACTIVE_RUNS: '1' });
  const state = { app: await createServer(config), config, dataDir, workspace, requests: () => count };
  await configureModel(state.app, { model: 'retry-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  await connectFixtureGitHub(t, state.app);
  t.after(async () => {
    await state.app.close();
    model.close();
    model.closeAllConnections();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });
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

test('retry waits persist across reopen, keep one task and user input, and release concurrency', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => index === 0 ? fail(response) : answer(response, '恢复后完成'));
  const original = await submit(state);
  const waiting = await waitFor(state, original.id, (view) => view.run.status === 'retry_wait');
  assert.equal(waiting.run.retryCount, 1);
  assert.equal(waiting.run.maxRetries, 2);
  assert.ok(waiting.run.nextRetryAt && waiting.run.nextRetryAt > Date.now());
  assert.equal(waiting.attempts[0]?.errorCode, 'model_error');
  await state.app.close();
  state.app = await createServer(state.config);
  const reopened = runView.parse((await state.app.inject({ url: `/api/runs/${original.id}` })).json());
  assert.equal(reopened.run.nextRetryAt, waiting.run.nextRetryAt);
  assert.equal(reopened.run.attemptId, waiting.run.attemptId);
  assert.equal(state.requests(), 1);
  const other = await submit(state, '独立任务');
  await waitFor(state, other.id, (view) => view.run.status === 'succeeded');
  makeDue(state, original.id);
  const done = await waitFor(state, original.id, (view) => view.run.status === 'succeeded');
  assert.equal(done.attempts.length, 2);
  assert.equal(done.attempts[1]?.reason, 'retry');
  assert.equal(done.items.filter((item) => item.kind === 'message' && item.role === 'user').length, 1);
  assert.equal(run.array().parse((await state.app.inject({ url: '/api/runs' })).json()).length, 2);
});

test('approval waits release the slot and saved decisions resume one task at a time', { timeout: 15_000 }, async (t) => {
  const held = new Map<string, ServerResponse>();
  const state = await fixture(t, (body, response) => {
    const prompt = body.messages.findLast((message) => message.role === 'user')?.content;
    assert.equal(typeof prompt, 'string');
    if (prompt === '独立任务' || body.messages.some((message) => message.role === 'tool')) held.set(String(prompt), response);
    else call(response, 'github__list_repositories', { page: 1 });
  });
  const first = await submit(state, '审批任务一');
  const firstWait = await waitFor(state, first.id, (view) => view.run.status === 'waiting_approval');
  const second = await submit(state, '审批任务二');
  const secondWait = await waitFor(state, second.id, (view) => view.run.status === 'waiting_approval');
  const other = await submit(state, '独立任务');
  await waitFor(state, other.id, () => held.has(other.prompt));

  await Promise.all([firstWait, secondWait].map(async (view) => {
    const approval = view.accessRequests[0];
    assert.ok(approval);
    const response = await state.app.inject({ method: 'POST', url: `/api/access-requests/${approval.id}/decision`, headers,
      payload: { decision: 'approved' } });
    assert.equal(response.statusCode, 200);
  }));
  await setTimeout(450);
  assert.deepEqual([...held.keys()], [other.prompt]);

  await state.app.close();
  held.clear();
  state.app = await createServer(state.config);
  await waitFor(state, other.id, () => held.has(other.prompt));
  await setTimeout(450);
  assert.deepEqual([...held.keys()], [other.prompt]);
  answer(held.get(other.prompt)!, '独立任务完成');
  await waitFor(state, first.id, () => held.has(first.prompt));
  await setTimeout(450);
  assert.equal(held.has(second.prompt), false);
  answer(held.get(first.prompt)!, '第一个审批任务完成');
  await waitFor(state, second.id, () => held.has(second.prompt));
  answer(held.get(second.prompt)!, '第二个审批任务完成');
  for (const item of [first, second, other]) await waitFor(state, item.id, (view) => view.run.status === 'succeeded');
});

test('expiry wakes a foreground child while the parent waits for a main slot', { timeout: 15_000 }, async (t) => {
  let held: ServerResponse | undefined;
  let parentResumed = false;
  const state = await fixture(t, (body, response) => {
    const prompt = body.messages.findLast((message) => message.role === 'user')?.content;
    const toolResult = body.messages.some((message) => message.role === 'tool');
    if (prompt === '独立任务') {
      held = response;
    } else if (prompt === '审批子任务') {
      if (toolResult) answer(response, '审批已过期');
      else call(response, 'github__list_repositories', { page: 1 });
    } else if (toolResult) {
      parentResumed = true;
      answer(response, '综合子任务结果');
    } else {
      call(response, 'subagent', { mode: 'foreground', title: '前台代理', task: '审批子任务' });
    }
  });
  const parent = await submit(state, '前台任务');
  const waiting = await waitFor(state, parent.id, (view) => view.run.status === 'waiting_approval');
  const child = waiting.subagents[0];
  assert.ok(child);
  const other = await submit(state, '独立任务');
  await waitFor(state, other.id, () => Boolean(held));

  const db = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  try { db.prepare('UPDATE access_requests SET expiresAt = ? WHERE runId = ?').run(Date.now() - 1, child.childRunId); }
  finally { db.close(); }
  const done = await waitFor(state, child.childRunId, (view) => view.run.status === 'succeeded');
  assert.equal(done.accessRequests[0]?.status, 'expired');
  await setTimeout(450);
  assert.equal(parentResumed, false);
  assert.ok(held);
  answer(held, '独立任务完成');
  await waitFor(state, parent.id, (view) => view.run.status === 'succeeded');
  assert.equal(parentResumed, true);
});

test('transient errors exhaust one shared two-retry budget and retain attempt history', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response) => fail(response));
  const original = await submit(state);
  for (const count of [1, 2]) {
    const waiting = await waitFor(state, original.id, (view) => view.run.status === 'retry_wait' && view.run.retryCount === count);
    assert.equal(waiting.attempts.length, count);
    makeDue(state, original.id);
  }
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'failed');
  assert.equal(done.run.lastErrorCode, 'retry_exhausted');
  assert.equal(done.run.retryCount, 2);
  assert.equal(done.attempts.length, 3);
  assert.ok(done.attempts.every((attempt) => attempt.finishedAt !== null && attempt.errorCode !== null));
  assert.equal(state.requests(), 3);
});

test('invalid credentials and account quota errors never enter automatic retry', { timeout: 15_000 }, async (t) => {
  for (const [status, error] of [[401, 'Invalid API key'], [403, 'Access denied'], [429, 'insufficient_quota']] satisfies [number, string][]) {
    await t.test(error, async (t) => {
      const state = await fixture(t, (_body, response) => fail(response, status, error));
      const original = await submit(state);
      const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
      assert.equal(done.run.status, 'failed');
      assert.equal(done.run.retryCount, 0);
      assert.equal(state.requests(), 1);
    });
  }
});

test('authentication status prefixes override generic provider errors without matching body status text', () => {
  for (const prefix of ['401:', '403:', 'OpenAI API error (401):', 'OpenAI API error (403):']) {
    const message = fauxAssistantMessage([], { stopReason: 'error', errorMessage: `${prefix} {"type":"api_error","message":"Access denied"}` });
    assert.equal(transientFailure('model_error', message), false, prefix);
  }
  const serverError = fauxAssistantMessage([], {
    stopReason: 'error', errorMessage: '503: {"type":"api_error","message":"upstream returned 401"}',
  });
  assert.equal(transientFailure('model_error', serverError), true);
});

test('retry waits can be cancelled or corrected without resurrecting the old attempt', { timeout: 15_000 }, async (t) => {
  for (const action of ['cancel', 'correct']) await t.test(action, async (t) => {
    const state = await fixture(t, (body, response, index) => {
      if (index === 0) fail(response);
      else { assert.match(JSON.stringify(body.messages), /新要求/); answer(response, '根据新要求完成'); }
    });
    const original = await submit(state);
    await waitFor(state, original.id, (view) => view.run.status === 'retry_wait');
    if (action === 'cancel') {
      await state.app.inject({ method: 'POST', url: `/api/runs/${original.id}/cancel`, headers });
      const done = await waitFor(state, original.id, (view) => view.run.status === 'cancelled');
      assert.equal(done.attempts.length, 1);
      assert.equal(state.requests(), 1);
      await state.app.close(); state.app = await createServer(state.config);
      assert.equal(state.requests(), 1);
    } else {
      assert.equal((await submit(state, '新要求：只输出一句话', original.threadId)).id, original.id);
      const done = await waitFor(state, original.id, (view) => view.run.status === 'succeeded');
      assert.equal(done.attempts[1]?.reason, 'correction');
      assert.equal(done.items.filter((item) => item.kind === 'message' && item.role === 'user').length, 2);
      assert.equal(state.requests(), 2);
    }
  });
});

test('automatic recovery reuses a completed operation by ID and blocks a fresh duplicate write', { timeout: 15_000 }, async (t) => {
  let operationId = '';
  const report = { title: '只保存一次', markdown: '已经保存的报告', sources: '' };
  const state = await fixture(t, (body, response, index) => {
    if (index === 0 || index === 2) call(response, 'create_report', report);
    else if (index === 1) fail(response);
    else if (index === 3) {
      assert.match(JSON.stringify(body.messages), /reuse_operation/);
      call(response, 'reuse_operation', { operationId });
    } else { assert.match(JSON.stringify(body.messages), /报告已保存/); answer(response, '使用原报告完成'); }
  });
  const original = await submit(state);
  const waiting = await waitFor(state, original.id, (view) => view.run.status === 'retry_wait');
  assert.equal(waiting.artifacts.length, 1);
  operationId = waiting.operations[0]?.id ?? '';
  assert.ok(operationId);
  makeDue(state, original.id);
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.artifacts.length, 1);
  assert.equal(done.operations.length, 1);
  assert.ok(done.items.some((item) => item.kind === 'tool' && item.name === 'create_report' && item.state === 'error'));
  assert.ok(done.items.some((item) => item.kind === 'tool' && item.name === 'reuse_operation' && item.state === 'done'));
  assert.equal(state.requests(), 5);
});

test('a model failure after a shell side effect never automatically reruns the command', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => index === 0
    ? call(response, 'bash', { command: 'printf x >> side-effect.txt' }) : fail(response));
  const path = join(state.workspace, 'side-effect.txt');
  const original = await submit(state);
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'failed');
  assert.equal(done.run.lastErrorCode, 'unsafe_operation');
  assert.equal(done.run.retryCount, 0);
  assert.equal(await readFile(path, 'utf8'), 'x');
  assert.equal(state.requests(), 2);
});

test('SIGKILL during a shell write recovers as uncertain and never repeats the side effect', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => index === 0
    ? call(response, 'bash', { command: 'printf x >> crash-effect.txt; sleep 5' })
    : answer(response, '命令中断，请核实执行结果'));
  const path = join(state.workspace, 'crash-effect.txt');
  assert.ok(!state.config.demo);
  await state.app.close();
  const worker = fork(fileURLToPath(new URL('./fixtures/replay-worker.ts', import.meta.url)), [state.dataDir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const ended = once(worker, 'exit');
  try {
    const [message] = await once(worker, 'message', { signal: AbortSignal.timeout(5000) });
    const { runId } = z.object({ runId: z.uuid() }).parse(message);
    let sideEffect = '';
    for (let count = 0; count < 160 && !sideEffect; count++) {
      try { sideEffect = await readFile(path, 'utf8'); }
      catch { await setTimeout(25); }
    }
    assert.equal(sideEffect, 'x', 'The side effect must start before SIGKILL');
    worker.kill('SIGKILL');
    await ended;
    state.app = await createServer(state.config);
    const done = await waitFor(state, runId, (view) => isTerminal(view.run.status));
    assert.equal(done.run.status, 'failed');
    assert.equal(done.run.lastErrorCode, 'unsafe_operation');
    assert.equal(done.run.retryCount, 0);
    assert.equal(done.operations[0]?.status, 'uncertain');
    assert.equal(await readFile(path, 'utf8'), 'x');
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await ended;
  }
});

test('operation receipts survive lost responses, validate identity, and do not deduplicate intentional repeats', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-operation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let store = new Store(join(directory, 'app.sqlite'));
  try {
    const original = store.createRun({ prompt: '生成报告', requestKey: randomUUID(), trigger: 'manual' });
    const attempt = store.createAttempt(original.id, 0);
    store.dispatchAttempt(attempt, 1);
    const draft = { runId: original.id, callId: 'first', tool: 'create_report', arguments: '{"title":"相同内容"}', replay: 'safe' } satisfies Omit<Parameters<Store['beginOperation']>[0], 'taskId'>;
    const operation = store.beginOperation({ ...draft, taskId: 11 });
    const write = { runId: original.id, taskId: 11, title: '相同内容', markdown: '正文', urls: [] };
    const result = store.createReport(write);
    store.close(); store = new Store(join(directory, 'app.sqlite'));
    assert.equal(store.createReport(write), result);
    assert.equal(store.reuseOperation(original.id, operation.id), result);
    assert.equal(store.artifactsForRun(original.id).length, 1);
    assert.throws(() => store.beginOperation({ ...draft, taskId: 11, arguments: '{}' }), /不匹配/);
    const second = store.beginOperation({ ...draft, taskId: 12, callId: 'second' });
    assert.notEqual(second.id, operation.id);
    store.createReport({ ...write, taskId: 12 });
    assert.equal(store.artifactsForRun(original.id).length, 2);
    const other = store.createRun({ prompt: '另一个任务', requestKey: randomUUID(), trigger: 'manual' });
    assert.throws(() => store.reuseOperation(other.id, operation.id), /找不到/);
    store.finishRun(store.getRun(original.id)!, 'succeeded', null);
    store.deleteThread(original.threadId);
    assert.deepEqual(store.operationsForRun(original.id), []);
    assert.equal(store.toolReceipt(11), undefined);
  } finally { store.close(); }
});

test('execution deadline stops a pending retry, and approval waits preserve its budget', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response) => fail(response));
  const original = await submit(state);
  await waitFor(state, original.id, (view) => view.run.status === 'retry_wait');
  const db = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  try { db.prepare('UPDATE runs SET deadlineAt = ? WHERE id = ?').run(Date.now() - 1, original.id); }
  finally { db.close(); }
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.lastErrorCode, 'deadline_exceeded');
  assert.equal(state.requests(), 1);
  const store = new Store(':memory:');
  try {
    const item = store.createRun({ prompt: '审批等待', requestKey: randomUUID(), trigger: 'manual' });
    store.dispatchAttempt(store.createAttempt(item.id, 0), 1);
    const deadline = store.getRun(item.id)?.deadlineAt;
    assert.ok(deadline && deadline >= Date.now() + EXECUTION_BUDGET_MS - 1000);
    const now = Date.now();
    store.markWaiting(item.id, true, now);
    store.markWaiting(item.id, false, now + 60_000);
    assert.equal(store.getRun(item.id)?.deadlineAt, deadline + 60_000);
  } finally { store.close(); }
  assert.equal(retryDelay(0, 0), 5000);
  assert.equal(retryDelay(1, 0), 20_000);
  assert.equal(replayPolicy('new_unreviewed_tool'), 'unsafe');
});

test('a correction arriving during failure handling survives a declined retry', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (body, response, index) => {
    if (index === 0) return fail(response);
    assert.match(JSON.stringify(body.messages), /新要求/);
    answer(response, '已处理新要求');
  });
  // Insert the correction after the runtime captured the failed submission, before retry eligibility is checked.
  const scheduleRetry = Store.prototype.scheduleRetry;
  t.mock.method(Store.prototype, 'scheduleRetry', function (this: Store, ...args: Parameters<Store['scheduleRetry']>) {
    this.createRun({ threadId: args[0].threadId, prompt: '新要求', trigger: 'manual', requestKey: randomUUID() });
    return scheduleRetry.apply(this, args);
  }, { times: 1 });
  const original = await submit(state);
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.run.revision, done.run.appliedRevision);
  assert.deepEqual(done.attempts.map((attempt) => attempt.phase), ['superseded', 'succeeded']);
  assert.equal(state.requests(), 2);
});

test('stale completion cannot settle another attempt, cancel its work or override cancellation', () => {
  const store = new Store(':memory:');
  try {
    const queued = store.createRun({ trigger: 'trial', prompt: '试跑', requestKey: randomUUID() });
    const first = store.createAttempt(queued.id, 0);
    store.dispatchAttempt(first, 1);
    const previous = store.getRun(queued.id)!;
    assert.ok(store.scheduleRetry(previous, first, 'model_error', '临时错误', 2));
    const retry = store.createAttempt(queued.id, 2);
    store.dispatchAttempt(retry, 2);
    const current = store.getRun(queued.id)!;
    assert.equal(previous.revision, current.revision);
    const child = store.createSubagent(current, 10, { mode: 'foreground', title: '调研', task: '独立任务' });
    store.createAccessRequest({ runId: current.id, taskId: 11, group: 'web', tool: 'search_web',
      scope: '{}', digest: 'query', expiresAt: Date.now() + 60_000 });

    assert.equal(store.finishRun(previous, 'failed', '旧错误'), false);
    assert.equal(store.currentAttempt(current.id)?.phase, 'running');
    assert.equal(store.getRun(child.childRunId)?.cancelRequested, false);
    assert.equal(store.accessForTask(11)?.status, 'pending');
    const stopping = store.requestCancel(current.id);
    assert.equal(store.finishRun(current, 'succeeded', null), false);
    assert.equal(store.finishRun(stopping, 'failed', '旧错误'), false);
    assert.deepEqual(store.listInbox(), []);
    assert.equal(store.finishRun(stopping, 'cancelled', null), true);
    assert.equal(store.finishRun(stopping, 'cancelled', null), false);
    assert.equal(store.getRun(current.id)?.status, 'cancelled');
    assert.equal(store.accessForTask(11)?.status, 'cancelled');
    assert.equal(store.listInbox().length, 1);
  } finally { store.close(); }
});

test('a non-zero bash exit code settles as failed rather than uncertain and allows subsequent tool calls', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => {
    if (index === 0) call(response, 'bash', { command: 'exit 1' });
    else if (index === 1) call(response, 'bash', { command: 'printf ok > recovered.txt' });
    else answer(response, '测试失败后已修复并重跑成功');
  });
  const path = join(state.workspace, 'recovered.txt');
  const original = await submit(state);
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.operations.length, 2);
  assert.equal(done.operations[0]?.status, 'failed');
  assert.equal(done.operations[1]?.status, 'completed');
  assert.equal(await readFile(path, 'utf8'), 'ok');
  assert.equal(state.requests(), 3);
});

test('a model failure after a non-zero bash exit still blocks automatic retry', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => index === 0
    ? call(response, 'bash', { command: 'printf x >> nonzero.txt; exit 2' }) : fail(response));
  const path = join(state.workspace, 'nonzero.txt');
  const original = await submit(state);
  const done = await waitFor(state, original.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'failed');
  assert.equal(done.run.lastErrorCode, 'unsafe_operation');
  assert.equal(done.run.retryCount, 0);
  assert.equal(done.operations[0]?.status, 'failed');
  assert.equal(await readFile(path, 'utf8'), 'x');
  assert.equal(state.requests(), 2);
});

test('a rejected request blocks a retry only until the user corrects the run', { timeout: 20_000 }, async (t) => {
  for (const correct of [false, true]) await t.test(correct ? 'corrected' : 'same revision', async (t) => {
    const state = await fixture(t, (body, response, index) => {
      if (index === 0) return call(response, 'github__list_repositories', { page: 1 });
      if (correct && body.messages.findLast(message => message.role === 'user')?.content !== '只回答问题') return;
      if (index <= 2) return fail(response);
      answer(response, '已完成');
    });
    const original = await submit(state);
    const waiting = await waitFor(state, original.id, view => view.run.status === 'waiting_approval');
    const request = waiting.accessRequests[0];
    assert.ok(request);
    const decision = await state.app.inject({ method: 'POST', url: `/api/access-requests/${request.id}/decision`,
      headers, payload: { decision: 'rejected' } });
    assert.equal(decision.statusCode, 200);
    if (correct) {
      await waitFor(state, original.id, () => state.requests() === 2);
      assert.equal((await submit(state, '只回答问题', original.threadId)).id, original.id);
    }
    const result = await waitFor(state, original.id, view => isTerminal(view.run.status) || view.run.status === 'retry_wait');
    assert.equal(result.accessRequests[0]?.status, 'rejected');
    if (!correct) {
      assert.equal(result.run.lastErrorCode, 'approval_rejected');
      assert.equal(result.run.retryCount, 0);
      return;
    }
    assert.equal(result.run.status, 'retry_wait');
    assert.equal(result.run.lastErrorCode, 'model_error');
    makeDue(state, original.id);
    await waitFor(state, original.id, view => view.run.status === 'succeeded');
  });
});

test('a corrected attempt can retry after an earlier completed shell command without repeating it', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, (_body, response, index) => {
    if (index === 0) return call(response, 'bash', { command: 'printf x >> before-correction.txt' });
    if (index === 1) return; // Hold the first attempt open until the correction aborts it.
    if (index === 2) return fail(response);
    answer(response, '已按新要求完成');
  });
  const original = await submit(state);
  await waitFor(state, original.id, () => state.requests() === 2);
  await submit(state, '停止执行命令，只回答问题', original.threadId);
  const result = await waitFor(state, original.id, view => isTerminal(view.run.status) || view.run.status === 'retry_wait');
  assert.equal(result.run.status, 'retry_wait');
  makeDue(state, original.id);
  const done = await waitFor(state, original.id, view => view.run.status === 'succeeded');
  assert.equal(done.operations.length, 1);
  assert.equal(await readFile(join(state.workspace, 'before-correction.txt'), 'utf8'), 'x');
});
