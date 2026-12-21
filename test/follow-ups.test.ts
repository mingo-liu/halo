import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../apps/server/storage/store.ts';
import type { WatchConnectorSnapshot } from '../apps/server/storage/watches.ts';
import { WatchWorker } from '../apps/server/watches/worker.ts';
import type { WatchObservation } from '../apps/server/watches/evaluate.ts';
import { followUpInput } from '../packages/contracts/index.ts';
import type { FollowUpInput } from '../packages/contracts/index.ts';

const start = Date.parse('2026-12-20T10:00Z');
const gh = { kind: 'github.issue_state', owner: 'octo', repository: 'halo', number: 7, intervalMinutes: 5 } as const;
const gmail = { kind: 'gmail.reply', threadId: 'abc', sentMessageId: 'sent', deadlineAt: start + 10000, intervalMinutes: 5 } as const;
const cal = { kind: 'calendar.event_time', calendarId: 'primary', eventId: 'event', intervalMinutes: 5 } as const;
const check = { kind: 'check_in', period: { kind: 'daily' }, time: '09:00' } as const;
const issue = (state: 'open' | 'closed', resourceId = 'I_7') => ({
  kind: 'github.issue_state' as const, state, stateReason: 'not_planned', resourceId, etag: '"abc"', updatedAt: start,
});

function fixture(source: FollowUpInput['source']) {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  const f = store.followUps;
  const serviceRevision = randomUUID();
  const snapshot = (): WatchConnectorSnapshot => ({
    permissionMode: 'allow', binding: { subject: 'user', accountKey: 'default', serviceRevision, accountLabel: 'tester',
      providerId: source.kind === 'github.issue_state' ? 'github' : 'google' },
  });
  const { id } = f.create({ goal: 'Goal', timezone: 'UTC', source }, randomUUID(), null, start);
  let now = start;
  const command = () => ({ expectedVersion: f.get(id).version, key: randomUUID(), serviceRevision });
  f.change(id, 'enable', command(), snapshot, now);
  const child = () => String(db.prepare('SELECT watchId FROM follow_up_rounds ORDER BY round DESC').get()!.watchId);
  let observation: WatchObservation;
  let etag: string | null = null;
  const worker = new WatchWorker({ store, connectorSnapshot: snapshot, clock: () => now, jitter: () => 0,
    reader: { async observe(input) { etag = input.etag; return observation; } } });
  async function observe(value: WatchObservation, advance = 1) {
    now += advance;
    observation = value;
    assert.equal(await worker.tick(), 1);
    await worker.drain();
    return f.get(id);
  }
  return { id, store, f, child, command, snapshot, observe, etag: () => etag,
    resume: (deadlineAt?: number) => f.change(id, 'continue', { ...command(), deadlineAt }, snapshot, ++now),
    close: async () => { await worker.close(); store.close(); } };
}

test('source contracts reject mixed targets and invalid intervals', () => {
  for (const source of [gh, gmail, cal, check]) {
    const input = { source, goal: 'Test', timezone: 'UTC' };
    assert.ok(followUpInput.safeParse(input).success);
    assert.equal(followUpInput.safeParse({ ...input, source: { ...source, unrelated: true } }).success, false);
    assert.equal(followUpInput.safeParse({ ...input, source: { ...source, intervalMinutes: 3 } }).success, false);
  }
});

test('Gmail carries seen IDs across rounds and merges late replies with expiry', async t => {
  const x = fixture(gmail);
  t.after(x.close);
  const messages = [{ id: 'sent', threadId: 'abc', internalDate: start, labelIds: ['SENT'], fromRaw: 'me@example.org' }];
  const observation = { kind: 'gmail.reply' as const, threadId: 'abc', messages };
  for (const id of ['a','b']) messages.push({ id, threadId: 'abc', internalDate: start + 12000, labelIds: [], fromRaw: 'a@example.org' });
  assert.equal((await x.observe(observation, 15000)).phase, 'needs_review');
  assert.match(x.f.inbox()[0]!.body, /截止后.*2 封/);
  assert.throws(() => x.resume());
  x.resume(start + 30000);
  assert.equal((await x.observe(observation)).phase, 'waiting');
  assert.equal((await x.observe(observation, 16000)).phase, 'needs_review');
  assert.match(x.f.inbox()[0]!.body, /未发现/);
  x.resume(start + 60000);
  messages.push({ ...messages[1]!, id: 'c' });
  assert.equal((await x.observe(observation)).phase, 'needs_review');
  assert.equal(x.store.listInbox().length, 3);
  assert.equal(x.store.watches.listInboxItems().length, 0);
  assert.equal(x.store.listRuns().length, 0);
});

test('issue closed on first read, 304, re-open at deadline and identity change', async t => {
  const x = fixture({ ...gh, deadlineAt: start + 900000 });
  t.after(x.close);
  assert.equal((await x.observe(issue('closed'))).phase, 'needs_review');
  assert.match(x.f.inbox()[0]!.body, /not_planned/);
  x.resume();
  assert.equal((await x.observe(issue('closed'))).phase, 'waiting');
  assert.equal((await x.observe({ kind: 'github.not_modified' }, 300000)).phase, 'waiting');
  assert.equal(x.etag(), '"abc"');
  assert.equal((await x.observe(issue('open'), 600000)).phase, 'needs_review');
  assert.equal(x.etag(), null);
  assert.equal(x.f.inbox().length, 2);
  x.resume();
  assert.equal((await x.observe(issue('closed', 'replaced'))).status, 'blocked');
});

test('Calendar reschedule continues against new end and stops on expiry or cancellation', async t => {
  const event = { kind: 'calendar.event_time', cancelled: false, allDay: false, summary: 'Call',
    startMs: start, endMs: start + 600000, updatedAt: null } as const;
  for (const initial of [true, false]) {
    const x = fixture(cal);
    t.after(x.close);
    if (!initial) {
      await x.observe(event);
      const changed = { ...event, endMs: start + 400000 };
      assert.ok((await x.observe(changed, 300000)).canContinue);
      x.resume();
      await x.observe(changed);
      assert.equal(x.store.watches.getState(x.child())?.nextCheckAt, changed.endMs);
      assert.equal((await x.observe(changed, 100000)).canContinue, false);
    } else {
      assert.equal((await x.observe({ ...event, cancelled: true })).phase, 'needs_review');
    }
    assert.throws(() => x.resume());
  }
  const x = fixture(cal);
  t.after(x.close);
  assert.equal((await x.observe({ ...event, endMs: start })).phase, 'needs_review');
  assert.match(x.f.inbox()[0]!.body, /结束/);
});

test('permission loss blocks only the associated follow-up and rejects changed accounts and stale leases', async t => {
  const x = fixture(gh);
  t.after(x.close);
  const [claimed] = x.store.watches.claimDue({ now: start, leaseMs: 60000, busySlots: new Set(), maxClaims: 1 });
  assert.ok(claimed);
  x.store.watches.blockByService('github', 'permission_changed');
  assert.equal(x.f.get(x.id).status, 'blocked');
  assert.throws(() => x.f.change(x.id, 'enable', x.command(), () => ({
    permissionMode: 'allow', binding: { ...x.snapshot().binding!, subject: 'other' },
  })));
  x.f.change(x.id, 'enable', x.command(), x.snapshot);
  x.f.change(x.id, 'cancel', x.command(), x.snapshot);
  assert.ok(x.store.watches.commitCheck({ claimed, connector: x.snapshot(), now: start + 1, baseline: null,
    etag: null, nextCheckAt: null, lastSuccessAt: null, failureCount: 0, degradedNotified: false,
    cooldownSince: null, errorCode: null, nextStatus: 'completed' }).stale);
  assert.equal(x.f.inbox().length, 1);
  x.f.delete(x.id, x.command());
  assert.equal(x.store.watches.count(), 0);
});

test('calendar all-day rescheduling uses exclusive end dates and cancellation never resumes', async t => {
  const x = fixture(cal);
  t.after(x.close);
  const event = { kind: 'calendar.event_time', cancelled: false, allDay: true, summary: 'Trip', updatedAt: null,
    startDate: '2026-12-20', endDate: '2026-12-21', endMs: Date.parse('2026-12-21T00:00Z') } as const;
  await x.observe(event);
  assert.equal((await x.observe({ ...event, endDate: '2026-12-22', endMs: event.endMs + 86400000 }, 300000)).phase, 'needs_review');
  assert.match(x.f.inbox()[0]!.body, /2026-12-21.*2026-12-22/);
  x.resume();
  assert.equal((await x.observe({ kind: 'calendar.event_time', cancelled: true, summary: null, updatedAt: null })).canContinue, false);
  assert.throws(() => x.resume());
});
