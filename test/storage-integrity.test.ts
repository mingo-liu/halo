import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Store } from '../apps/server/storage/store.ts';

test('only an active distillation job in the queued generation shows retry diagnostics', (t) => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  t.after(() => store.close());
  const memory = store.memory;
  const threadId = randomUUID();
  const { generation } = memory.setAutoDistillEnabled(true);
  const first = memory.enqueueCompletedRun(threadId, randomUUID());
  assert.ok(first);
  const completed = memory.createDistillJob({ id: randomUUID(), threadId, generation, fromSeq: 0, targetSeq: first });
  assert.ok(memory.completeDistillJob({ ...completed, jobId: completed.id, hasBudgetRemainder: false }));
  const second = memory.enqueueCompletedRun(threadId, randomUUID());
  assert.ok(second);
  const cancelled = memory.createDistillJob({ id: randomUUID(), threadId, generation, fromSeq: first, targetSeq: second });
  memory.parkDistillJob(cancelled.id, threadId, 2, 'skipped');
  assert.ok(memory.skipParkedDistillJob(cancelled.id));
  const third = memory.enqueueCompletedRun(threadId, randomUUID());
  assert.ok(third);
  const current = memory.createDistillJob({ id: randomUUID(), threadId, generation, fromSeq: second, targetSeq: third });
  memory.parkDistillJob(current.id, threadId, 3, 'retry later');
  const jobs = memory.listDistillJobs();
  assert.equal(jobs.length, 3);
  assert.partialDeepStrictEqual(jobs[0], { state: 'parked', attempts: 3, lastError: 'retry later' });
  for (const job of jobs.slice(1)) assert.partialDeepStrictEqual(job, { attempts: 0, lastError: null });
  db.exec('UPDATE memory_distill_queue SET generation = generation + 1');
  assert.partialDeepStrictEqual(memory.listDistillJobs()[0], { attempts: 0, lastError: null });
});

test('corrupt watch rows warn without exposing content, preserve pagination and fail export', (t) => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(db);
  t.after(() => store.close());
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const input = {
    title: 'Issue', timezone: 'UTC', intervalMinutes: 15,
    rule: { kind: 'github.issue_state', owner: 'octo', repository: 'halo', number: 7 },
  } as const;
  const watch = store.watches.create(input);
  const insert = db.prepare(`INSERT INTO watch_events VALUES (?, ?, 1, ?, 'issue_state', ?, ?, NULL, 0)`);
  const valid = JSON.stringify({ title: 'Issue', summary: 'Closed' });
  for (const [i, delta] of [valid, valid, 'PRIVATE_BROKEN_JSON', '{}', valid].entries()) {
    insert.run(randomUUID(), watch.id, i + 1, delta, i + 1);
  }
  const first = store.watches.listEvents(watch.id, { limit: 2 });
  assert.deepEqual(first.items.map(item => item.sequence), [5]);
  assert.ok(first.nextCursor);
  const empty = store.watches.listEvents(watch.id, { cursor: first.nextCursor, limit: 1 });
  assert.deepEqual(empty.items, []);
  assert.ok(empty.nextCursor);
  const last = store.watches.listEvents(watch.id, { cursor: empty.nextCursor, limit: 2 });
  assert.deepEqual(last.items.map(item => item.sequence), [2, 1]);
  assert.equal(last.nextCursor, null);
  assert.equal(store.watches.listInboxItems().length, 3);
  assert.throws(() => [...store.exportRecords()], /Invalid record in watch_events/);
  db.exec("UPDATE watch_events SET id = 'invalid' WHERE sequence = 5");
  assert.equal(store.watches.latestEvent(watch.id), null);
  assert.ok(store.watches.listEvents(watch.id, { limit: 1 }).nextCursor?.startsWith('4:'));
  const broken = store.watches.create(input);
  db.prepare("UPDATE watches SET input = 'PRIVATE_BROKEN_JSON' WHERE id = ?").run(broken.id);
  assert.deepEqual(store.watches.listRaw(), [watch]);
  assert.throws(() => [...store.exportRecords()], /Invalid record in watches/);
  const messages = warnings.mock.calls.map(call => String(call.arguments[0])).join('\n');
  assert.match(messages, /watch_events/);
  assert.match(messages, /watches/);
  assert.doesNotMatch(messages, /PRIVATE_BROKEN_JSON/);
});
