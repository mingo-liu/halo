import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { accessRequest, permissions, run, runView, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';

test('permission requests enforce expiry, cancellation, revocation and conversation deletion', () => {
  const store = new Store(':memory:');
  try {
    assert.deepEqual(store.getPermissions(), { web: 'allow', github: 'ask', gmail: 'ask', calendar: 'ask', drive: 'ask', docs: 'ask', sheets: 'ask', figma: 'ask', slack: 'ask', feishu: 'ask' });
    const created = store.createRun({ prompt: '读取仓库', requestKey: randomUUID(), trigger: 'manual' });
    store.dispatchAttempt(store.createAttempt(created.id, 0), 1);
    const item = store.getRun(created.id)!;
    const draft = { runId: item.id, group: 'github', tool: 'github__list_repositories', scope: '{"page":1}', digest: 'exact-arguments-and-connection', expiresAt: Date.now() + 60_000 } satisfies Omit<Parameters<Store['createAccessRequest']>[0], 'taskId'>;
    const first = store.createAccessRequest({ ...draft, taskId: 1 });
    assert.equal(store.createAccessRequest({ ...draft, taskId: 1 }).id, first.id);
    store.decideAccessRequest(first.id, 'approved');
    assert.equal(store.pendingSignals(item.id)[0]?.id, first.id);
    store.markSignalSent(first.id);
    store.markAccessApplied(1);
    assert.equal(store.decideAccessRequest(first.id, 'approved').status, 'applied');
    const expired = store.createAccessRequest({ ...draft, taskId: 2, expiresAt: Date.now() - 1 });
    assert.throws(() => store.decideAccessRequest(expired.id, 'approved'), /过期/);
    const revoked = store.createAccessRequest({ ...draft, taskId: 3 });
    store.setPermissions({ web: 'allow', github: 'deny' });
    assert.equal(store.accessForTask(3)?.status, 'rejected');
    assert.throws(() => store.decideAccessRequest(revoked.id, 'approved'), /已处理/);
    assert.ok(store.pendingSignals(item.id).some((signal) => signal.id === revoked.id));
    const stopped = store.createAccessRequest({ ...draft, taskId: 4 });
    store.requestCancel(item.id);
    assert.throws(() => store.decideAccessRequest(stopped.id, 'approved'), /停止/);
    store.finishRun(item, 'cancelled', null);
    assert.equal(store.accessForTask(4)?.status, 'cancelled');
    store.deleteThread(item.threadId);
    assert.deepEqual(store.listAccessRequests(), []);
  } finally { store.close(); }
});

test('tool gates park before execution, survive restart, and enforce denied policies', { timeout: 25_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-permissions-'));
  const config = { dataDir: join(directory, 'data'), workspaceDir: join(directory, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  let server = await createServer(config);
  const headers = { 'x-halo-request': '1' };
  async function waitFor(id: string, predicate: (view: RunView) => boolean) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed');
      if (predicate(view)) return view;
      await setTimeout(50);
    }
    throw new Error('Task did not reach permission state');
  }
  async function submit() {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '权限测试' } })).json());
    return run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers, payload: { prompt: '调研 SQLite WAL', key: randomUUID() } })).json());
  }
  try {
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', payload: { web: 'deny' } })).statusCode, 403);
    for (const payload of [{ notes: 'allow' }, { web: 'invalid' }, { unknown: true }]) {
      assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload })).statusCode, 400);
    }
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { web: 'ask', github: 'ask' } })).statusCode, 200);
    const item = await submit();
    const parked = await waitFor(item.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal(parked.run.status, 'waiting_approval');
    assert.equal(parked.artifacts.length, 0);
    assert.ok(!parked.items.some((entry) => entry.kind === 'tool' && entry.state === 'done'));
    const first = parked.accessRequests[0];
    assert.ok(first);
    assert.equal((await server.inject({ method: 'POST', url: `/api/access-requests/${first.id}/decision`, payload: { decision: 'approved' } })).statusCode, 403);
    await server.close();
    server = await createServer(config);
    assert.equal(permissions.parse((await server.inject({ url: '/api/permissions' })).json()).web, 'ask');
    const approved = await server.inject({ method: 'POST', url: `/api/access-requests/${first.id}/decision`, headers, payload: { decision: 'approved' } });
    assert.equal(approved.statusCode, 200);
    const next = await waitFor(item.id, (view) => view.accessRequests.some((entry) => entry.tool === 'read_source' && entry.status === 'pending'));
    const second = next.accessRequests.find((entry) => entry.tool === 'read_source');
    assert.ok(second);
    await server.inject({ method: 'POST', url: `/api/access-requests/${second.id}/decision`, headers, payload: { decision: 'approved' } });
    const done = await waitFor(item.id, (view) => view.run.status === 'succeeded');
    assert.equal(done.artifacts.length, 1);
    assert.ok(done.accessRequests.every((entry) => entry.status === 'applied'));
    const revokedRun = await submit();
    await waitFor(revokedRun.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { web: 'deny', github: 'deny' } });
    const revoked = await waitFor(revokedRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(revoked.artifacts.length, 0);
    assert.equal(revoked.accessRequests[0]?.status, 'rejected');
    assert.ok(revoked.items.some((entry) => entry.kind === 'tool' && entry.state === 'error'));
    const deniedRun = await submit();
    const denied = await waitFor(deniedRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(denied.accessRequests.length, 0);
    assert.equal(denied.artifacts.length, 0);
    assert.ok(accessRequest.array().parse((await server.inject({ url: '/api/access-requests' })).json()).length >= 3);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('pending approvals and active runs remain visible beyond the recent history window', () => {
  const store = new Store(':memory:');
  try {
    const now = Date.now();
    for (let i = 1; i <= 202; i++) {
      const item = store.createRun({ prompt: String(i), trigger: 'manual', requestKey: randomUUID() }, now + i);
      store.dispatchAttempt(store.createAttempt(item.id, 0), i);
      store.createAccessRequest({ runId: item.id, taskId: i, group: 'web', tool: 'search_web', scope: '{}',
        digest: 'fixture', expiresAt: now + 60_000 });
      if (i > 1) store.finishRun(store.getRun(item.id)!, 'succeeded', null);
    }
    const runs = store.listRuns();
    const requests = store.listAccessRequests();
    assert.equal(runs.length, 201);
    assert.equal(requests.length, 201);
    assert.equal(runs[0]?.prompt, '202');
    assert.equal(runs.at(-1)?.status, 'waiting_approval');
    const pending = requests.filter((item) => item.status === 'pending');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.runId, runs.at(-1)?.id);
    store.decideAccessRequest(pending[0]!.id, 'rejected');
    assert.equal(store.listAccessRequests().length, 200);
    assert.equal(store.listRuns().length, 201);
  } finally { store.close(); }
});

test('the mail history limit never hides a draft awaiting review', () => {
  const store = new Store(':memory:');
  try {
    const sender = { account: 'test', from: 'test@example.com', grant: randomUUID() };
    const now = Date.now();
    for (let i = 1; i <= 101; i++) {
      const item = store.createRun({ prompt: String(i), trigger: 'manual', requestKey: randomUUID() });
      store.mail.create(item.id, item.revision, sender, { to: ['to@example.com'], subject: String(i), body: 'test' }, now + i);
      store.finishRun(item, 'succeeded', null);
    }
    const drafts = store.mail.list();
    assert.equal(drafts.length, 101);
    assert.equal(drafts.at(-1)?.subject, '1');
    for (const draft of drafts) store.mail.decide(draft.id, draft.version, 'reject');
    assert.equal(store.mail.list().length, 100);
  } finally { store.close(); }
});
