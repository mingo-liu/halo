import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { inboxPage, schedule } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const plan = { title: 'Review', prompt: 'Review today', kind: 'agent', enabled: true,
  time: '09:00', timezone: 'Pacific/Auckland', period: { kind: 'daily' } } as const;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'halo-automations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'app.sqlite');
  const open = () => createServer(readConfig({ HALO_DATA_DIR: root, HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1' }));
  return { path, open };
}

test('saving a pending proposal never activates it, including saves from an older editor', async t => {
  const { path, open } = await fixture(t);
  const store = new Store(path);
  const draft = store.plans.create(plan, { pending: true });
  store.close();
  const app = await open();
  t.after(() => app.close());
  const edit = async (expectedVersion: number, changes: object) => schedule.parse((await app.inject({
    url: '/api/schedules/' + draft.id, method: 'PATCH', headers, payload: { expectedVersion, ...changes },
  })).json());
  const saved = await edit(draft.version, { ...plan, title: 'Edited' });
  assert.partialDeepStrictEqual(saved, { title: 'Edited', status: 'pending', enabled: false, nextRunAt: null });
  const updated = await edit(saved.version, { prompt: 'Changed', enabled: false });
  assert.equal(updated.status, 'pending');
  const enabled = await edit(updated.version, { enabled: true });
  assert.equal(enabled.status, 'active');
  assert.ok(enabled.nextRunAt);
  const paused = await edit(enabled.version, { enabled: false });
  assert.equal((await edit(paused.version, { title: 'Paused' })).status, 'paused');
});

test('dispatched and trial runs retain their timezone through deletion, restart and retry', async t => {
  const { path, open } = await fixture(t);
  const seed = new Store(path);
  const one = seed.plans.create({ ...plan, period: { kind: 'once', at: 2000 } }, { now: 1000 });
  seed.enqueueDue(2000);
  const dispatched = seed.listRuns()[0]!;
  seed.finishRun(dispatched, 'failed', 'test');
  const trial = seed.plans.create(plan, { pending: true });
  seed.close();
  const app = await open();
  const key = randomUUID();
  try {
    const result = await app.inject({ method: 'POST', headers, url: '/api/schedules/' + trial.id + '/runs', payload: { key } });
    assert.equal(result.statusCode, 202);
  } finally { await app.close(); }
  const store = new Store(path);
  try {
    store.deleteSchedule(one.id);
    store.deleteSchedule(trial.id);
  } finally { store.close(); }
  const reopened = new Store(path);
  t.after(() => reopened.close());
  assert.equal(reopened.getInput(key)?.timezone, plan.timezone);
  assert.equal(reopened.inputsForRun(dispatched.id)[0]?.timezone, plan.timezone);
  const retry = reopened.retryRun(dispatched.id, randomUUID(), 0);
  assert.equal(reopened.runTimezone(retry), plan.timezone);
});

test('inbox keeps open reviews on the first page and counts unread history across a timestamp tie', async t => {
  const { path, open } = await fixture(t);
  const db = new DatabaseSync(path);
  const store = new Store(db);
  const f = store.followUps;
  const draft = f.create({ goal: 'Read', timezone: 'UTC',
    source: { kind: 'check_in', period: { kind: 'once', at: 2000 }, time: '00:00' } }, randomUUID(), null, 1000);
  f.change(draft.id, 'enable', { expectedVersion: 1, key: randomUUID() }, () => assert.fail(), 1000);
  store.enqueueDue(2000);
  const review = store.listInbox()[0]!;
  const insert = db.prepare("INSERT INTO reminders VALUES(?,?,'Walk','Walk',?,3000,0,NULL)");
  for (let i = 0; i < 201; i++) insert.run(randomUUID(), draft.id, i);
  const watch = store.watches.create({ title: 'Issue', timezone: 'UTC', intervalMinutes: 5,
    rule: { kind: 'github.issue_state', owner: 'o', repository: 'r', number: 1 } });
  db.prepare("INSERT INTO watch_events VALUES(?,?,1,1,'issue_state',?,3000,NULL,0)")
    .run(randomUUID(), watch.id, JSON.stringify({ title: 'Issue', summary: 'Open' }));
  const run = store.createRun({ trigger: 'schedule', prompt: 'test', requestKey: randomUUID() });
  store.finishRun(run, 'failed', 'error');
  store.close();
  const app = await open();
  t.after(() => app.close());
  const first = inboxPage.parse((await app.inject('/api/inbox/page')).json());
  assert.equal(first.unread, 204);
  assert.equal(first.items.length, 201);
  assert.ok(first.items[0]?.kind === 'follow_up' && first.items[0].current?.id === draft.id);
  assert.ok(first.nextCursor);
  const older = inboxPage.parse((await app.inject('/api/inbox/page?cursor=' + encodeURIComponent(first.nextCursor))).json());
  assert.equal(older.nextCursor, null);
  assert.equal(older.items.length, 3);
  assert.equal(new Set([...first.items, ...older.items].map(item => item.id)).size, 204);
  for (const item of [...first.items, ...older.items].slice(1)) {
    assert.equal((await app.inject({ method: 'PATCH', headers, url: '/api/inbox/' + item.id })).statusCode, 200);
  }
  assert.deepEqual((await app.inject('/api/inbox/unread')).json(), { unread: 1 });
  await app.inject({ method: 'PATCH', headers, url: '/api/inbox/' + review.id });
  const read = inboxPage.parse((await app.inject('/api/inbox/page')).json());
  assert.equal(read.unread, 0);
  assert.equal(read.items[0]?.id, review.id);
  assert.equal((await app.inject('/api/inbox/page?cursor=bad')).statusCode, 400);
});

test('50 active follow-ups project the same account and round as individual reads in one query', t => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  t.after(() => store.close());
  const serviceRevision = randomUUID();
  const snapshot = () => ({ permissionMode: 'allow' as const, binding: { providerId: 'github' as const,
    subject: 'me', accountLabel: 'User', accountKey: 'default', serviceRevision } });
  const expected = [];
  for (let i = 1; i <= 50; i++) {
    const draft = store.followUps.create({ goal: 'Issue', timezone: 'UTC',
      source: { kind: 'github.issue_state', owner: 'o', repository: 'r', number: i, intervalMinutes: 5 } }, randomUUID());
    const active = store.followUps.change(draft.id, 'enable', { key: randomUUID(), expectedVersion: 1, serviceRevision }, snapshot);
    expected.push(store.followUps.view(active, snapshot));
  }
  const prepare = t.mock.method(db, 'prepare');
  const actual = store.followUps.list(snapshot);
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(actual, expected);
});
