import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { accessRequest, executionSecurity, isTerminal, run, runView, sandboxAccessScope, thread } from '../packages/contracts/index.ts';
import type { ExecutionMode, RunView } from '../packages/contracts/index.ts';
import { configureModel } from './fixtures/model-settings.ts';
import { connectFixtureGitHub } from './fixtures/connectors.ts';

type Step = { name: string; arguments: object };
const headers = { 'x-halo-request': '1' };
const destination = 'srt-approval-test.invalid:443';
const alternateDestination = 'srt-alternate-test.invalid:8443';

async function fixture(t: TestContext, mode: ExecutionMode, steps: (path: string) => Step[]) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'halo-sandbox-approval-')));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  const external = join(directory, 'external.txt');
  const policy = join(directory, 'sandbox.json');
  await writeFile(external, 'initial');
  await writeFile(policy, JSON.stringify({
    mode,
    manual: { writePaths: [external], domains: [mode === 'manual' ? destination : alternateDestination] },
    full: { writePaths: [external], domains: [mode === 'full' ? destination : alternateDestination] },
  }));
  const calls = steps(external);
  const model = createModelServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = z.object({ messages: z.array(z.object({ role: z.string() })) }).parse(JSON.parse(raw));
    const step = calls[input.messages.filter((message) => message.role === 'tool').length];
    const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
      function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] } : { role: 'assistant', content: '操作完成。' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'sandbox-approval', object: 'chat.completion.chunk', created: 1, model: 'approval-model',
      choices: [{ index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  let app: Awaited<ReturnType<typeof createServer>> | undefined;
  t.after(async () => {
    await app?.close();
    model.close();
    model.closeAllConnections();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_SANDBOX_CONFIG: policy });
  app = await createServer(config);
  const security = await app.inject({ url: '/api/execution-security' });
  assert.equal(security.statusCode, 200, security.body);
  assert.deepEqual(executionSecurity.parse(security.json()), {
    mode, srtAvailable: true, workspace: join(directory, '.halo', 'workspace'), networkDomains: [destination],
  });
  await configureModel(app, { model: 'approval-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: 'http://127.0.0.1:' + address.port + '/v1' });
  await connectFixtureGitHub(t, app);
  const conversation = thread.parse((await app.inject({ url: '/api/threads/main' })).json());
  async function submit(threadId: string) {
    assert.ok(app);
    const submitted = await app.inject({ method: 'POST', url: `/api/threads/${threadId}/runs`, headers,
      payload: { key: randomUUID(), prompt: '执行隔离审批测试' } });
    assert.equal(submitted.statusCode, 202, submitted.body);
    const active = run.parse(submitted.json());
    return async (predicate: (view: RunView) => boolean) => {
      for (let poll = 0; poll < 160; poll += 1) {
        assert.ok(app);
        const view = runView.parse((await app.inject({ url: '/api/runs/' + active.id })).json());
        if (predicate(view)) return view;
        if (isTerminal(view.run.status)) assert.fail(JSON.stringify(view));
        await setTimeout(40);
      }
      throw new Error('Task did not reach the expected sandbox approval state.');
    };
  }
  return {
    external,
    async reopen() { await app?.close(); app = await createServer(config); },
    waitFor: await submit(conversation.id),
    async submitNew() {
      assert.ok(app);
      const created = thread.parse((await app.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '测试审批模式' } })).json());
      return submit(created.id);
    },
    async getMode() {
      assert.ok(app);
      return executionSecurity.parse((await app.inject('/api/execution-security')).json());
    },
    async putMode(payload: object, requestHeaders: Record<string, string> = headers) {
      assert.ok(app);
      return app.inject({ method: 'PUT', url: '/api/execution-security', headers: requestHeaders, payload });
    },
    async decide(id: string, decision: 'approved' | 'rejected') {
      assert.ok(app);
      const response = await app.inject({ method: 'POST', url: '/api/access-requests/' + id + '/decision', headers, payload: { decision } });
      assert.equal(response.statusCode, 200, response.body);
      return accessRequest.parse(response.json());
    },
  };
}

// The reserved .invalid hostname needs no Internet service. SRT rejects an ungranted host at its proxy
// with 403; granting it permits DNS resolution, which fails deterministically for the reserved name.
const networkCommand = "curl -sS -v --max-time 5 https://" + destination + "/ 2>&1 || true";

function pending(view: RunView, count: number) {
  return view.accessRequests.length === count && view.accessRequests.some((item) => item.status === 'pending');
}

test('Manual runs inside the workspace and applies each external file or network grant only once', { timeout: 30_000 }, async (t) => {
  const state = await fixture(t, 'manual', (external) => [
    { name: 'write', arguments: { path: 'workspace.txt', content: 'workspace probe' } },
    { name: 'bash', arguments: { command: 'cat workspace.txt' } },
    { name: 'edit', arguments: { path: external, edits: [{ oldText: 'initial', newText: 'first approved write' }] } },
    { name: 'write', arguments: { path: external, content: 'second write' } },
    { name: 'bash', arguments: { command: networkCommand, sandbox: { domains: [destination] } } },
    { name: 'bash', arguments: { command: networkCommand } },
    { name: 'search_web', arguments: { query: 'public reference' } },
  ]);
  const first = await state.waitFor((view) => pending(view, 1));
  const edit = first.accessRequests[0];
  assert.ok(edit);
  assert.equal(edit.tool, 'edit');
  assert.equal(edit.group, 'sandbox');
  assert.deepEqual(sandboxAccessScope.parse(JSON.parse(edit.scope)).writePaths, [state.external]);
  assert.ok(first.items.some((item) => item.kind === 'tool' && item.name === 'bash' && item.text.includes('workspace probe')));
  assert.equal(await readFile(state.external, 'utf8'), 'initial');
  await state.reopen();
  await state.decide(edit.id, 'approved');

  const second = await state.waitFor((view) => pending(view, 2));
  const write = second.accessRequests.find((item) => item.tool === 'write');
  assert.ok(write && write.id !== edit.id);
  assert.equal(await readFile(state.external, 'utf8'), 'first approved write');
  await state.decide(write.id, 'rejected');

  const third = await state.waitFor((view) => pending(view, 3));
  const network = third.accessRequests.find((item) => item.tool === 'bash');
  assert.ok(network);
  assert.deepEqual(sandboxAccessScope.parse(JSON.parse(network.scope)).domains, [destination]);
  await state.decide(network.id, 'approved');

  const fourth = await state.waitFor((view) => pending(view, 4));
  const web = fourth.accessRequests.find((item) => item.tool === 'search_web');
  assert.ok(web);
  assert.equal(web.group, 'web');
  await state.decide(web.id, 'rejected');

  const done = await state.waitFor((view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.deepEqual(done.accessRequests.map((item) => item.status), ['applied', 'rejected', 'applied', 'rejected']);
  assert.equal(await readFile(state.external, 'utf8'), 'first approved write');
  const shell = done.items.filter((item) => item.kind === 'tool' && item.name === 'bash');
  assert.match(shell.at(-2)?.text ?? '', /502/);
  assert.match(shell.at(-1)?.text ?? '', /403/);
});

test('Full uses fixed SRT grants without local approvals and still gates private connector reads', { timeout: 25_000 }, async (t) => {
  const state = await fixture(t, 'full', (external) => [
    { name: 'write', arguments: { path: external, content: 'fixed SRT write' } },
    { name: 'bash', arguments: { command: networkCommand } },
    { name: 'github__list_repositories', arguments: { page: 1 } },
  ]);
  const waiting = await state.waitFor((view) => pending(view, 1));
  assert.equal(await readFile(state.external, 'utf8'), 'fixed SRT write');
  assert.ok(waiting.items.some((item) => item.kind === 'tool' && item.name === 'bash' && /502/.test(item.text)));
  const approval = waiting.accessRequests[0];
  assert.ok(approval);
  assert.equal(approval.group, 'github');
  await state.decide(approval.id, 'rejected');
  const done = await state.waitFor((view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.equal(done.accessRequests.length, 1);
});

test('switching modes persists for new runs and preserves a pending Manual approval across restart', { timeout: 25_000 }, async (t) => {
  const state = await fixture(t, 'manual', (external) => [
    { name: 'write', arguments: { path: external, content: 'configured external write' } },
  ]);
  const waiting = await state.waitFor((view) => pending(view, 1));
  const approval = waiting.accessRequests[0];
  assert.ok(approval);
  assert.equal((await state.putMode({ mode: 'full' }, { ...headers, origin: 'http://unrelated.invalid' })).statusCode, 403);
  assert.equal((await state.putMode({ mode: 'full', networkDomains: ['unlisted.invalid:443'] })).statusCode, 400);
  assert.equal((await state.getMode()).mode, 'manual');

  const changed = await state.putMode({ mode: 'full' });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(executionSecurity.parse(changed.json()).networkDomains, [alternateDestination]);
  await state.reopen();
  assert.equal((await state.getMode()).mode, 'full');
  assert.equal((await state.waitFor((view) => pending(view, 1))).accessRequests[0]?.id, approval.id);
  assert.equal(await readFile(state.external, 'utf8'), 'initial');
  await state.decide(approval.id, 'approved');
  const old = await state.waitFor((view) => isTerminal(view.run.status));
  assert.equal(old.accessRequests[0]?.status, 'applied');

  await writeFile(state.external, 'initial');
  const full = await state.submitNew();
  const done = await full((view) => isTerminal(view.run.status));
  assert.equal(done.run.status, 'succeeded');
  assert.deepEqual(done.accessRequests, []);
  assert.equal(await readFile(state.external, 'utf8'), 'configured external write');

  assert.equal((await state.putMode({ mode: 'manual' })).statusCode, 200);
  assert.deepEqual((await state.getMode()).networkDomains, [destination]);
  const manual = await state.submitNew();
  const pendingAgain = (await manual((view) => pending(view, 1))).accessRequests[0];
  assert.ok(pendingAgain);
  assert.notEqual(pendingAgain.id, approval.id);
  await state.decide(pendingAgain.id, 'rejected');
  await manual((view) => isTerminal(view.run.status));
});
