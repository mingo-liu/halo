import { DatabaseSync } from 'node:sqlite';
import { Store } from '../apps/server/storage/store.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listAutomations } from '../apps/server/automations/views.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { automationHistory, automationSummary, schedule, watchView } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };

test('automations combine existing plans and pending watches without executing them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'halo-automations-'));
  const server = await createServer(readConfig({
    HALO_DATA_DIR: join(root, 'data'), HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1',
  }));
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const plan = schedule.parse((await server.inject({
    method: 'POST', url: '/api/schedules', headers,
    payload: { kind: 'reminder', title: 'Lunch', prompt: 'Lunch', time: '12:00',
      timezone: 'UTC', period: { kind: 'daily' }, enabled: true },
  })).json());
  const watch = watchView.parse((await server.inject({
    method: 'POST', url: '/api/watches', headers,
    payload: { key: randomUUID(), input: { title: 'Release', timezone: 'UTC',
      rule: { kind: 'github.issue_state', owner: 'owner', repository: 'repo', number: 42 } } },
  })).json());
  const rows = automationSummary.array().parse((await server.inject('/api/automations')).json());
  assert.deepEqual(rows, listAutomations([plan], [watch]));
  assert.equal(rows.find(row => row.kind === 'schedule')?.next?.time, plan.nextRunAt);
  assert.equal(rows.find(row => row.kind === 'watch')?.item.status, 'pending');
  assert.deepEqual((await server.inject('/api/runs')).json(), []);
  assert.deepEqual((await server.inject('/api/inbox')).json(), []);

  const tied = listAutomations([{ ...plan, kind: 'agent' }], [
    { ...watch, id: plan.id, updatedAt: plan.updatedAt, status: 'blocked' },
  ]);
  assert.deepEqual(tied.map(row => row.kind), ['schedule', 'watch']);
  assert.ok(tied[0]?.capabilities.includes('trial'));
  assert.equal(tied[1]?.item.status, 'blocked');
  assert.deepEqual(tied[1]?.capabilities, ['edit', 'cancel']);
  assert.equal(listAutomations([plan], [{ ...watch, updatedAt: plan.updatedAt + 1 }])[0]?.kind, 'watch');
});

test('history separates dispatch from failed runs and pages watch events with the same source ID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'halo-automation-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'app.sqlite');
  const store = new Store(path);
  const id = randomUUID();
  const now = Date.now();
  try {
    store.plans.create({
      kind: 'agent', title: 'Summary', prompt: 'Summarize', timezone: 'UTC', time: '09:00',
      enabled: true, period: { kind: 'once', at: now - 1000 },
    }, { id, now: now - 2000 });
    store.enqueueDue(now);
    const runId = store.plans.history(id)[0]!.runId!;
    assert.equal(store.plans.historyWithRunStatus(id)[0]?.runStatus, 'queued');
    store.finishRun(store.getRun(runId)!, 'failed', 'fixture');
    store.watches.create({
      title: 'Updates', timezone: 'UTC', intervalMinutes: 15,
      rule: { kind: 'github.issue_state', owner: 'octocat', repository: 'repo', number: 42 },
    }, { id });
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare('INSERT INTO occurrences(scheduleId,dueAt,time,status) VALUES(?,?,?,?)');
    for (let i = 1; i <= 101; i++) insert.run(id, now - 1000 - i, now, i === 1 ? 'skipped' : 'delivered');
    for (const sequence of [1, 2]) {
      db.prepare(`INSERT INTO watch_events(id,watchId,generation,sequence,kind,delta,observedAt)
        VALUES(?,?,1,?,'degraded',?,?)`).run(randomUUID(), id, sequence,
        JSON.stringify({ title: 'Updates', summary: 'Unavailable', gap: { from: now - 10, to: now } }), now);
    }
  } finally {
    db.close();
  }
  const server = await createServer(readConfig({
    HALO_DATA_DIR: root, HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1',
  }));
  try {
    const schedulePath = `/api/automations/schedule/${id}/history`;
    const watchPath = `/api/automations/watch/${id}/history`;
    const history = automationHistory.parse((await server.inject(schedulePath)).json());
    assert.equal(history.kind, 'schedule');
    assert.equal(history.items.length, 100);
    assert.equal(history.nextCursor, null);
    assert.equal(history.items[0]?.status, 'dispatched');
    assert.equal(history.items[0]?.runStatus, 'failed');
    assert.equal(history.items[1]?.status, 'skipped');
    assert.equal(history.items[2]?.status, 'delivered');
    assert.equal(history.items[2]?.runStatus, null);
    const first = automationHistory.parse((await server.inject(watchPath + '?limit=1')).json());
    assert.equal(first.kind, 'watch');
    assert.ok(first.nextCursor);
    assert.equal(first.items[0]?.delta.gap?.to, now);
    const last = automationHistory.parse((await server.inject(watchPath + '?cursor=' + encodeURIComponent(first.nextCursor))).json());
    assert.equal(last.kind, 'watch');
    assert.equal(last.nextCursor, null);
    assert.equal(last.items.length, 1);
    assert.notEqual(last.items[0]?.id, first.items[0]?.id);
    assert.equal((await server.inject(watchPath + '?cursor=invalid')).statusCode, 400);
    assert.equal((await server.inject(schedulePath + '?cursor=invalid')).statusCode, 400);
    assert.equal((await server.inject(schedulePath.replace(id, randomUUID()))).statusCode, 404);
    assert.equal((await server.inject(watchPath.replace(id, randomUUID()))).statusCode, 404);
  } finally {
    await server.close();
  }
});
