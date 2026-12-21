import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../apps/server/storage/store.ts';
import { FollowUps } from '../apps/server/storage/follow-ups.ts';
import { Watches } from '../apps/server/storage/watches.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { automationHistory, automationSummary, followUpView, inboxItem } from '../packages/contracts/index.ts';

const now = Date.parse('2026-03-07T21:00Z');
const personal = { goal: 'Read the book', timezone: 'America/New_York',
  source: { kind: 'check_in', period: { kind: 'daily' }, time: '02:30', question: 'Which chapter?' } } as const;
const local = (): never => assert.fail('check-ins must not consult connectors');
const command = (expectedVersion: number) => ({ expectedVersion, key: randomUUID() });

test('personal check-ins survive restart, skip DST gaps and await one decision per round', async t => {
  const root = await mkdtemp(join(tmpdir(), 'halo-check-in-'));
  const path = join(root, 'app.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.plans.subscribe({ endpoint: 'https://fcm.googleapis.com/example', keys: { auth: 'test', p256dh: 'test' } });
  const key = randomUUID();
  const draft = store.followUps.create(personal, key, null, now);
  const { id } = draft;
  assert.deepEqual(store.followUps.create(personal, key), draft);
  assert.throws(() => store.followUps.create({ ...personal, goal: 'changed' }, key));
  const enable = command(1);
  const active = store.followUps.change(id, 'enable', enable, local, now);
  const dueAt = Date.parse('2026-03-09T06:30Z');
  assert.equal(store.followUps.view(active, local, now).nextAt, dueAt);
  assert.deepEqual(store.listSchedules(), []);
  store.close();
  store = new Store(path);
  assert.deepEqual(store.followUps.change(id, 'enable', enable, local), active);
  const late = dueAt + 3 * 86400000;
  store.enqueueDue(late);
  store.enqueueDue(late + 1);
  assert.equal(store.listInbox().length, 1);
  assert.equal(store.plans.dueDeliveries(late).length, 1);
  assert.equal(store.listRuns().length, 0);
  const [card] = store.followUps.inbox(local);
  assert.equal(card?.body, 'Which chapter?');
  assert.equal(card.dueAt, dueAt);
  store.markRead(card.id);
  const f = store.followUps;
  assert.equal(f.get(id).phase, 'needs_review');
  f.change(id, 'pause', command(3), local, late);
  assert.equal(f.change(id, 'enable', command(4), local, late).phase, 'needs_review');
  const decision = { ...command(5), note: 'Chapter 2' };
  const next = f.change(id, 'continue', decision, local, late);
  assert.deepEqual(f.change(id, 'continue', decision, local, late), next);
  assert.throws(() => f.change(id, 'complete', command(5), local, late));
  assert.equal(next.round, 2);
  assert.equal(f.inbox(local)[0]?.current, null);
  assert.equal(f.inbox(local)[0]?.read, true);
  assert.deepEqual(store.plans.dueDeliveries(late), []);
  assert.equal(f.view(next, local, late).nextAt, late + 86400000);
  assert.ok(JSON.stringify([...store.exportRecords()]).includes('Chapter 2'));
  f.change(id, 'complete', command(6), local, late);
  const deletion = command(7);
  f.delete(id, deletion);
  f.delete(id, deletion);
  assert.deepEqual(store.listInbox(), []);
  assert.deepEqual(store.plans.dueDeliveries(late), []);
  assert.throws(() => f.create(personal, key));
});

test('backup pauses active children, overdue resume delivers once and one-shot continuation requires a new time', () => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  try {
    const f = store.followUps;
    const { id } = f.create({ ...personal, source: { ...personal.source, period: { kind: 'once', at: now + 100 } } }, randomUUID(), null, now);
    f.change(id, 'enable', command(1), local, now);
    const revision = randomUUID();
    const snap = () => ({ permissionMode: 'allow' as const, binding: { providerId: 'github' as const,
      subject: 'me', accountKey: 'default', accountLabel: 'Me', serviceRevision: revision } });
    const ext = f.create({ ...personal, source: { kind: 'github.issue_state', owner: 'o', repository: 'r', number: 1, intervalMinutes: 5 } }, randomUUID());
    f.change(ext.id, 'enable', { ...command(1), serviceRevision: revision }, snap, now);
    Watches.quarantineBackup(db, now);
    FollowUps.quarantineBackup(db, now);
    assert.equal(f.get(id).status, 'paused');
    assert.equal(f.get(ext.id).status, 'paused');
    assert.equal(store.watches.activeCount(), 0);
    store.enqueueDue(now + 200);
    assert.equal(store.listInbox().length, 0);
    f.change(id, 'enable', command(3), local, now + 200);
    store.enqueueDue(now + 201);
    assert.equal(store.listInbox().length, 1);
    assert.throws(() => f.change(id, 'continue', command(5), local, now + 210));
    const next = f.change(id, 'continue', { ...command(5), deadlineAt: now + 500 }, local, now + 210);
    assert.equal(f.view(next, local).nextAt, now + 500);
  } finally { store.close(); }
});

test('HTTP keeps children private and returns one review card with versioned history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'halo-follow-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new DatabaseSync(join(root, 'app.sqlite'));
  const store = new Store(db);
  const { id } = store.followUps.create(personal, randomUUID(), null, now);
  store.followUps.change(id, 'enable', command(1), local, now);
  store.enqueueDue(now + 4 * 86400000);
  const { id: external } = store.followUps.create({ ...personal, source: {
    kind: 'github.issue_state', owner: 'owner', repository: 'repo', number: 2, intervalMinutes: 5,
  } }, randomUUID());
  const serviceRevision = randomUUID();
  store.followUps.change(external, 'enable', { ...command(1), serviceRevision }, () => ({
    permissionMode: 'allow', binding: { subject: 'user', accountKey: 'default', serviceRevision, accountLabel: 'tester', providerId: 'github' },
  }));
  const child = String(db.prepare('SELECT scheduleId FROM follow_up_rounds WHERE followUpId=?').get(id)?.scheduleId);
  const watch = String(db.prepare('SELECT watchId FROM follow_up_rounds WHERE followUpId=?').get(external)?.watchId);
  store.close();
  const server = await createServer(readConfig({ HALO_DATA_DIR: root, HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1' }));
  const headers = { 'x-halo-request': '1' };
  try {
    const list = automationSummary.array().parse((await server.inject('/api/automations')).json());
    assert.deepEqual(list.map(r => r.kind), ['follow_up','follow_up']);
    for (const path of ['schedules', 'watches']) assert.deepEqual((await server.inject('/api/' + path)).json(), []);
    for (const path of ['schedules/' + child, 'watches/' + watch, 'watches/' + watch + '/events',
      'automations/watch/' + watch + '/history', 'automations/schedule/' + child + '/history']) {
      assert.equal((await server.inject('/api/' + path)).statusCode, 404);
    }
    assert.equal((await server.inject({ method: 'POST', headers, url: '/api/watches/' + watch + '/check' })).statusCode, 404);
    const [card] = inboxItem.array().parse((await server.inject('/api/inbox')).json());
    assert.ok(card?.kind === 'follow_up' && card.current?.phase === 'needs_review');
    const url = '/api/follow-ups/' + id;
    const payload = { ...command(3), decision: 'complete', note: 'Done' };
    const result = await server.inject({ method: 'POST', headers, url: url + '/resolve', payload });
    assert.equal(followUpView.parse(result.json()).status, 'completed');
    const history = automationHistory.parse((await server.inject('/api/automations/follow_up/' + id + '/history')).json());
    assert.equal(history.kind, 'follow_up');
    assert.equal(history.items[0]?.note, 'Done');
    assert.equal((await server.inject({ method: 'DELETE', headers, url, payload: command(4) })).statusCode, 200);
    assert.equal((await server.inject(url)).statusCode, 404);
  } finally { await server.close(); }
});

test('a failed notification transaction rolls back the review, child dispatch and push together', () => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  try {
    const f = store.followUps;
    const { id } = f.create(personal, randomUUID(), null, now);
    f.change(id, 'enable', command(1), local, now);
    const due = f.view(f.get(id), local).nextAt!;
    store.plans.subscribe({ endpoint: 'https://fcm.googleapis.com/test', keys: { auth: 'test', p256dh: 'test' } });
    db.exec("CREATE TRIGGER fail_push BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'fail_push'); END");
    assert.throws(() => store.enqueueDue(due), /fail_push/);
    assert.equal(f.get(id).phase, 'waiting');
    assert.deepEqual(f.inbox(), []);
    db.exec('DROP TRIGGER fail_push');
    store.enqueueDue(due);
    assert.equal(f.inbox().length, 1);
    assert.equal(store.plans.dueDeliveries(due).length, 1);
  } finally { store.close(); }
});
