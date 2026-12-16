import { configureModel } from './fixtures/model-settings.ts';
import { connectFixtureGitHub } from './fixtures/connectors.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { history, isTerminal, run, runSubmission, runView, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const modelInput = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) });
type ModelInput = z.infer<typeof modelInput>;

function emit(response: ServerResponse, delta: object, finish: string | null) {
  response.write(`data: ${JSON.stringify({ id: 'steer-test', object: 'chat.completion.chunk', created: 1, model: 'steer-model',
    choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  if (finish) response.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext, handle: (body: ModelInput, response: ServerResponse, index: number) => Promise<void>) {
  const requests: ModelInput[] = [];
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = modelInput.parse(JSON.parse(text));
    requests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    await handle(body, response, requests.length - 1);
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const root = await mkdtemp(join(tmpdir(), 'halo-steer-'));
  const dataDir = join(root, 'data');
  const config = readConfig({ HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: join(root, 'workspace') });
  const state = { app: await createServer(config), config, requests, dataDir };
  await configureModel(state.app, { model: 'steer-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  await connectFixtureGitHub(t, state.app);
  t.after(async () => { await state.app.close(); model.close(); model.closeAllConnections(); await rm(root, { recursive: true, force: true }); });
  return state;
}

async function waitFor(app: Awaited<ReturnType<typeof createServer>>, id: string, check: (view: RunView) => boolean): Promise<RunView> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = runView.parse((await app.inject({ url: `/api/runs/${id}` })).json());
    if (check(view)) return view;
    await setTimeout(25);
  }
  throw new Error('Task did not reach the expected state');
}

async function waitForAdmission(dataDir: string, key: string) {
  const db = new DatabaseSync(join(dataDir, 'app.sqlite'), { readOnly: true });
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (db.prepare("SELECT a.submissionId FROM run_attempts a JOIN run_inputs i ON i.runId = a.runId AND i.id <= a.revision WHERE i.requestKey = ? AND a.phase = 'running' ORDER BY a.id DESC LIMIT 1").get(key)?.submissionId) return;
      await setTimeout(25);
    }
    throw new Error('Steer was not durably admitted');
  } finally { db.close(); }
}

test('a new requirement cancels the in-flight answer and regenerates with all inputs and attachments, preserving one task', { timeout: 20_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const final = Promise.withResolvers<void>();
  const correctedStarted = Promise.withResolvers<void>();
  const state = await fixture(t, async (body, response, index) => {
    if (index === 0) {
      response.once('close', () => cancelled.resolve());
      emit(response, { role: 'assistant', content: 'OLD_DRAFT：0/1 背包应当倒序遍历容量。' }, null);
      started.resolve();
    } else {
      const text = JSON.stringify(body.messages);
      assert.ok(!text.includes('OLD_DRAFT'), 'The obsolete draft must be absent from model context');
      assert.ok(text.includes('完全背包'));
      emit(response, { role: 'assistant', content: '完全背包 Go 实现：每个物品可以重复使用，容量正序遍历。' }, null);
      correctedStarted.resolve();
      await final.promise;
      emit(response, {}, 'stop');
    }
  });
  t.after(() => final.resolve());
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '纠正背包类型' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const firstPayload = { key: randomUUID(), prompt: '使用 Go 实现 0/1 背包，容量 10', files: [{ name: 'weights.txt', data: Buffer.from('WEIGHTS_KEEP').toString('base64') }] };
  const first = runSubmission.parse((await state.app.inject({ method: 'POST', url, headers, payload: firstPayload })).json());
  await started.promise;
  const secondPayload = { key: randomUUID(), prompt: '还是改成完全背包吧', files: [
    { name: 'requirements.txt', data: Buffer.from('NEEDED_FEATURES').toString('base64') },
    { name: 'reference.png', data: (await readFile(new URL('fixtures/uploads/sample.png', import.meta.url))).toString('base64') },
  ] };
  const secondResponse = await state.app.inject({ method: 'POST', url, headers, payload: secondPayload });
  assert.equal(secondResponse.statusCode, 202, secondResponse.body);
  const second = runSubmission.parse(secondResponse.json());
  assert.equal(second.id, first.id);
  assert.ok(second.revision > first.revision);
  const pending = runView.parse((await state.app.inject({ url: `/api/runs/${first.id}` })).json());
  assert.equal(pending.partial, '', 'Old streaming content must be suppressed as soon as the requirement is accepted');
  await cancelled.promise;
  await correctedStarted.promise;
  await waitForAdmission(state.dataDir, secondPayload.key);
  assert.equal((await state.app.inject({ method: 'POST', url, headers, payload: secondPayload })).statusCode, 202);
  assert.equal((await state.app.inject({ method: 'POST', url, headers, payload: { ...secondPayload, prompt: 'same key, different input' } })).statusCode, 409);
  const users = state.requests.at(-1)?.messages.filter((message) => message.role === 'user');
  assert.equal(users?.length, 2);
  assert.ok(JSON.stringify(users?.[0]).includes('WEIGHTS_KEEP'));
  const parts = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(users?.[1]?.content);
  assert.ok(parts.some((part) => part.type === 'image_url'));
  assert.ok(parts.some((part) => part.text?.includes('NEEDED_FEATURES')));
  final.resolve();
  const done = await waitFor(state.app, first.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded', done.run.error ?? 'Task failed');
  assert.equal(done.run.revision, done.run.appliedRevision);
  const answers = done.items.filter((item) => item.kind === 'message' && item.role === 'assistant' && !item.superseded);
  assert.equal(answers.length, 1);
  assert.match(answers[0]?.text ?? '', /完全背包/);
  assert.equal(state.requests.length, 2, 'Correction must start without waiting for the old answer to finish');
  await state.app.close();
  state.app = await createServer(state.config);
  const restored = history.parse((await state.app.inject({ url: `/api/threads/${created.id}/messages` })).json());
  assert.equal(restored.items.filter((item) => item.kind === 'message' && item.role === 'user').length, 2);
  assert.ok(restored.items.filter((item) => item.kind === 'message' && item.text.includes('OLD_DRAFT')).every((item) => item.kind === 'message' && item.superseded));
  assert.equal((await state.app.inject({ url: '/api/runs' })).json().length, 1);
});

test('reasoning-only and truncated answers fail visibly instead of reporting success', { timeout: 15_000 }, async (t) => {
  for (const mode of ['length', 'empty', 'partial'] as const) {
    await t.test(mode, async (t) => {
      const state = await fixture(t, async (_body, response) => {
        emit(response, { role: 'assistant', reasoning_content: 'fixture reasoning' }, null);
        emit(response, mode === 'partial' ? { content: '尚未完成的正文' } : {}, mode === 'empty' ? 'stop' : 'length');
      });
      const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '截断诊断' } })).json());
      const submitted = run.parse((await state.app.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
        payload: { key: randomUUID(), prompt: '完整回答' } })).json());
      const done = await waitFor(state.app, submitted.id, (view) => isTerminal(view.run.status));
      assert.equal(done.run.status, 'failed');
      assert.match(done.run.error ?? '', mode === 'empty' ? /没有返回可展示的正文/ : /长度上限/);
      if (mode === 'partial') assert.ok(done.items.some((item) => item.text.includes('尚未完成的正文')));
    });
  }
});

test('rapid corrections are combined and a stopped task does not restart automatically', { timeout: 15_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const corrected = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const state = await fixture(t, async (body, response, index) => {
    emit(response, { role: 'assistant', content: index ? '最新方案' : '旧方案' }, null);
    if (index === 0) started.resolve();
    else {
      assert.ok(JSON.stringify(body.messages).includes('完全背包'));
      assert.ok(JSON.stringify(body.messages).includes('使用 int64'));
      response.once('close', () => closed.resolve());
      corrected.resolve();
    }
  });
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '连续纠正' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const first = run.parse((await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: 'Go 0/1 背包' } })).json());
  await started.promise;
  const keys = [randomUUID(), randomUUID()];
  const responses = await Promise.all(['改成完全背包', '使用 int64'].map((prompt, index) => state.app.inject({ method: 'POST', url, headers, payload: { key: keys[index], prompt } })));
  for (const response of responses) assert.equal(response.statusCode, 202);
  await corrected.promise;
  assert.equal(state.requests.length, 2, 'Inputs arriving during the same switch should share a fresh generation');
  await state.app.inject({ method: 'POST', url: `/api/runs/${first.id}/cancel`, headers });
  const cancelled = await waitFor(state.app, first.id, (view) => isTerminal(view.run.status));
  assert.equal(cancelled.run.status, 'cancelled');
  await closed.promise;
  await state.app.close();
  state.app = await createServer(state.config);
  assert.equal(state.requests.length, 2, 'Restart must not revive a manually stopped task');
  const users = history.parse((await state.app.inject({ url: `/api/threads/${created.id}/messages` })).json()).items.filter((item) => item.kind === 'message' && item.role === 'user');
  assert.equal(users.length, 3);
});

test('an admitted generation and prepared inputs recover after reopen without duplicating inputs or the submission', { timeout: 15_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const state = await fixture(t, async (_body, response, index) => {
    if (index === 0) {
      emit(response, { role: 'assistant', content: '正在读取仓库…', tool_calls: [{ index: 0, id: 'park', type: 'function', function: {
        name: 'github__list_repositories', arguments: JSON.stringify({ page: 1 }),
      } }] }, 'tool_calls');
      started.resolve();
    } else emit(response, { role: 'assistant', content: '已根据当前要求完成。' }, 'stop');
  });
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '恢复生成' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const first = run.parse((await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '读取 GitHub 仓库' } })).json());
  await started.promise;
  const parked = await waitFor(state.app, first.id, (view) => view.run.status === 'waiting_approval');
  const approval = parked.accessRequests[0];
  assert.ok(approval);
  await state.app.close();
  const db = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  const original = db.prepare('SELECT submissionId FROM run_attempts WHERE runId = ?').get(first.id)?.submissionId;
  db.prepare("UPDATE run_attempts SET submissionId = NULL, phase = 'preparing' WHERE runId = ?").run(first.id);
  db.prepare('UPDATE run_inputs SET entryId = NULL WHERE runId = ?').run(first.id);
  db.close();
  state.app = await createServer(state.config);
  await waitFor(state.app, first.id, (view) => view.run.status === 'waiting_approval');
  await state.app.inject({ method: 'POST', url: `/api/access-requests/${approval.id}/decision`, headers, payload: { decision: 'rejected' } });
  const done = await waitFor(state.app, first.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(state.requests.length, 2);
  assert.equal(state.requests[1]?.messages.filter((message) => message.role === 'user').length, 1);
  const restored = new DatabaseSync(join(state.dataDir, 'app.sqlite'), { readOnly: true });
  assert.equal(restored.prepare('SELECT submissionId FROM run_attempts WHERE runId = ?').get(first.id)?.submissionId, original);
  restored.close();
});

test('correction preserves completed tool results and excludes superseded prose from the next request', { timeout: 15_000 }, async (t) => {
  const waiting = Promise.withResolvers<void>();
  const state = await fixture(t, async (body, response, index) => {
    if (index === 0) {
      const user = body.messages.find((message) => message.role === 'user');
      const metadata = z.array(z.object({ id: z.string() })).parse(JSON.parse(String(user?.content).split('\n').at(-1) ?? ''));
      emit(response, { role: 'assistant', content: 'OBSOLETE_TOOL_PROSE', tool_calls: [{ index: 0, id: 'read-once', type: 'function', function: {
        name: 'read_attachment', arguments: JSON.stringify({ id: metadata[0]?.id, offset: 0 }),
      } }] }, 'tool_calls');
    } else if (index === 1) {
      emit(response, { role: 'assistant', content: 'OBSOLETE_FINAL_DRAFT' }, null);
      waiting.resolve();
    } else {
      assert.ok(body.messages.some((message) => message.role === 'tool' && String(message.content).includes('TOOL_RESULT_KEEP')));
      assert.ok(!JSON.stringify(body.messages).includes('OBSOLETE_TOOL_PROSE'));
      assert.ok(!JSON.stringify(body.messages).includes('OBSOLETE_FINAL_DRAFT'));
      emit(response, { role: 'assistant', content: '保留已读取的数据，按新要求回答。' }, 'stop');
    }
  });
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '保留工具结果' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const first = run.parse((await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '读取附件',
    files: [{ name: 'source.txt', data: Buffer.from('TOOL_RESULT_KEEP').toString('base64') }] } })).json());
  await waiting.promise;
  await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '改成新的解释方式' } });
  const done = await waitFor(state.app, first.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded', done.run.error ?? 'Task failed');
  assert.equal(state.requests.length, 3);
  assert.equal(done.items.filter((item) => item.kind === 'tool' && item.name === 'read_attachment').length, 1);
});

test('a correction persisted during the admission crash window recovers prepared inputs before replacing the attempt', { timeout: 15_000 }, async (t) => {
  const state = await fixture(t, async (body, response, index) => {
    if (index === 0) emit(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'park', type: 'function', function: {
      name: 'github__list_repositories', arguments: JSON.stringify({ page: 1 }),
    } }] }, 'tool_calls');
    else {
      assert.equal(body.messages.filter((message) => message.role === 'user').length, 2);
      emit(response, { role: 'assistant', content: '改用完全背包，无需读取仓库。' }, 'stop');
    }
  });
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '恢复时纠正' } })).json());
  const first = run.parse((await state.app.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
    payload: { key: randomUUID(), prompt: 'Go 0/1 背包' } })).json());
  await waitFor(state.app, first.id, (view) => view.run.status === 'waiting_approval');
  await state.app.close();
  const db = new DatabaseSync(join(state.dataDir, 'app.sqlite'));
  db.prepare("UPDATE run_attempts SET phase = 'preparing', submissionId = NULL WHERE runId = ?").run(first.id);
  db.prepare('UPDATE run_inputs SET entryId = NULL WHERE runId = ?').run(first.id);
  db.prepare('INSERT INTO run_inputs (runId, requestKey, prompt, createdAt, afterEntry) VALUES (?, ?, ?, ?, 0)').run(first.id, randomUUID(), '改成完全背包，不读仓库', Date.now());
  db.prepare('UPDATE runs SET revision = (SELECT MAX(id) FROM run_inputs WHERE runId = ?) WHERE id = ?').run(first.id, first.id);
  db.close();
  state.app = await createServer(state.config);
  const done = await waitFor(state.app, first.id, (view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded', done.run.error ?? 'Task failed');
  assert.equal(done.items.filter((item) => item.kind === 'message' && item.role === 'user').length, 2);
  assert.ok(done.accessRequests.every((request) => request.status === 'cancelled'));
});

test('retry retains every correction and remains idempotent', { timeout: 15_000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const state = await fixture(t, async (body, response, index) => {
    if (index === 0) { emit(response, { role: 'assistant', content: '旧输出' }, null); started.resolve(); }
    else if (index === 1) emit(response, { role: 'assistant', reasoning_content: 'fixture reasoning' }, 'length');
    else {
      assert.match(String(body.messages.filter((message) => message.role === 'user').at(-1)?.content), /完全背包/);
      emit(response, { role: 'assistant', content: '完全背包，Go 实现完成。' }, 'stop');
    }
  });
  const created = thread.parse((await state.app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '纠正后重试' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const first = run.parse((await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '用 Go 实现 0/1 背包' } })).json());
  await started.promise;
  await state.app.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '改成完全背包' } });
  assert.equal((await waitFor(state.app, first.id, (view) => isTerminal(view.run.status))).run.status, 'failed');
  const key = randomUUID();
  const retry = run.parse((await state.app.inject({ method: 'POST', url: `/api/runs/${first.id}/retry`, headers, payload: { key } })).json());
  assert.equal((await waitFor(state.app, retry.id, (view) => isTerminal(view.run.status))).run.status, 'succeeded');
  const duplicate = await state.app.inject({ method: 'POST', url: `/api/runs/${first.id}/retry`, headers, payload: { key } });
  assert.equal(run.parse(duplicate.json()).id, retry.id);
  assert.equal(state.requests.length, 3);
});
