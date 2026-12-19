import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AgentRuntime } from '../apps/server/agent/runtime.ts';
import { initializeWorkspace, loadWorkspaceContext, MemoryMutationService } from '../apps/server/agent/workspace-memory.ts';
import { readConfig } from '../apps/server/config.ts';
import { Store } from '../apps/server/storage/store.ts';
import { fetchGmailWatchCandidates } from '../apps/server/watches/sources.ts';

test('50 watch views use five statements including connector snapshots', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 50; i++) {
    store.watches.create({ title: String(i), timezone: 'UTC', intervalMinutes: 15,
      rule: { kind: 'gmail.reply', threadId: 'thread', sentMessageId: 'message' } });
  }
  const now = Date.now();
  store.watches.setCooldown('google', 'default', 'gmail', now + 60000);
  const queries = t.mock.method(DatabaseSync.prototype, 'prepare');
  const snapshots = store.connectors.watchSnapshots(false, true);
  const views = store.watches.listViews(snapshots, now);
  assert.equal(queries.mock.callCount(), 5);
  assert.equal(views.length, 50);
  const gmail = snapshots.get('gmail');
  assert.ok(gmail);
  assert.deepEqual(views, store.watches.listRaw().map((watch) => store.watches.toView(watch, gmail, now)));
});

test('unchanged memory context avoids write transactions and still detects external edits', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-index-'));
  const store = new Store(':memory:');
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  initializeWorkspace(directory);
  const service = new MemoryMutationService(directory, store);
  service.syncIndex();
  const transaction = t.mock.method(store.memory, 'transaction');
  loadWorkspaceContext(directory, true, service);
  assert.equal(transaction.mock.callCount(), 0);
  writeFileSync(join(directory, 'MEMORY.md'), 'new text');
  assert.equal(loadWorkspaceContext(directory, true, service).memory, 'new text');
});

test('Gmail candidate metadata uses four workers and retains list order', async (t) => {
  const messages = Array.from({ length: 12 }, (_, i) => ({ id: 'm' + i, threadId: 't' + i }));
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = new URL(url).pathname.split('/').at(-1);
    if (id === 'messages') return Response.json({ messages });
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, id === 'm0' ? 20 : 1));
    active--;
    return Response.json({ id });
  });
  const results = await fetchGmailWatchCandidates('fake');
  assert.equal(peak, 4);
  assert.deepEqual(results.map((item) => item.sentMessageId), messages.map((item) => item.id));
});

test('Gmail rate limiting stops further metadata work', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (new URL(url).pathname.endsWith('/messages')) {
      return Response.json({ messages: Array.from({ length: 10 }, (_, i) => ({ id: 'm' + i, threadId: 't' + i })) });
    }
    calls++;
    return Response.json({}, { status: 429 });
  });
  await assert.rejects(fetchGmailWatchCandidates('fake'), { kind: 'rate_limited' });
  assert.equal(calls, 4);
});

test('expireApprovals avoids write queries when no approval is due and expires due approvals', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const updateCount = () => prepare.mock.calls.filter((call) => String(call.arguments[0]).includes('UPDATE access_requests')).length;

  store.expireApprovals(1_000);
  assert.equal(updateCount(), 0);

  const run = store.createRun({ prompt: 'test', requestKey: randomUUID(), trigger: 'manual' }, 1_000);
  store.createAccessRequest({
    runId: run.id, taskId: 101, group: 'github', tool: 'github__list_repositories',
    scope: 'list', digest: 'digest-1', expiresAt: 2_000,
  });
  prepare.mock.resetCalls();

  store.expireApprovals(1_500);
  assert.equal(updateCount(), 0);
  assert.equal(store.accessRequestsForRun(run.id)[0]?.status, 'pending');

  store.expireApprovals(2_000);
  assert.equal(updateCount(), 1);
  assert.equal(store.accessRequestsForRun(run.id)[0]?.status, 'expired');
  assert.equal(store.pendingSignals(run.id).length, 1);
});

test('AgentRuntime pump skips idle approval writes and pre-indexes active subagents', async (t) => {
  const baseTime = Date.parse('2026-12-01T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseTime });
  const root = mkdtempSync(join(tmpdir(), 'halo-pump-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  const store = new Store(join(dataDir, 'app.sqlite'));
  const config = readConfig({ HALO_DATA_DIR: dataDir, HALO_WORKSPACE_DIR: workspaceDir, HALO_DEMO: '1', HALO_MAX_ACTIVE_RUNS: '1' });
  const runtime = await AgentRuntime.open(store, config, { report: () => {}, completion: () => {} });
  t.after(async () => {
    await runtime.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const expire = t.mock.method(store, 'expireApprovals');
  const activeSubagents = t.mock.method(store, 'activeSubagentRunIds');
  const subagentForRun = t.mock.method(store, 'subagentForRun');

  await runtime.tick();
  assert.equal(expire.mock.callCount(), 0);
  assert.equal(activeSubagents.mock.callCount(), 0);
  assert.equal(subagentForRun.mock.callCount(), 0);

  const parent = store.createRun({ prompt: 'parent', requestKey: randomUUID(), trigger: 'manual' }, baseTime);
  const attempt = store.createAttempt(parent.id, 0);
  store.dispatchAttempt(attempt, 1);
  const parentWithAttempt = store.getRun(parent.id);
  assert.ok(parentWithAttempt);
  const child1 = store.createSubagent(parentWithAttempt, 11, { title: 'child-1', task: 'task-1', mode: 'background' });
  const child2 = store.createSubagent(parentWithAttempt, 12, { title: 'child-2', task: 'task-2', mode: 'background' });
  assert.equal(store.scheduleRetry(parentWithAttempt, attempt, 'model_error', 'retry later', 0, baseTime), true);
  store.createAccessRequest({
    runId: parent.id, taskId: 201, group: 'github', tool: 'github__list_repositories',
    scope: 'list', digest: 'digest-2', expiresAt: baseTime + 5_000,
  });

  assert.deepEqual(store.activeSubagentRunIds(), new Set([child1.childRunId, child2.childRunId]));

  expire.mock.resetCalls();
  activeSubagents.mock.resetCalls();
  subagentForRun.mock.resetCalls();

  await runtime.tick();
  assert.equal(expire.mock.callCount(), 0);
  assert.equal(activeSubagents.mock.callCount(), 1);
  assert.equal(subagentForRun.mock.callCount(), 0);
  assert.equal(store.accessRequestsForRun(parent.id)[0]?.status, 'pending');

  t.mock.timers.setTime(baseTime + 5_000);
  await runtime.tick();
  assert.equal(expire.mock.callCount(), 1);
  assert.equal(store.accessRequestsForRun(parent.id)[0]?.status, 'expired');
});
