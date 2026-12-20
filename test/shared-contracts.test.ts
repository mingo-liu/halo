import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../apps/server/storage/store.ts';
import { calendarListEventsArgs, githubListIssuesArgs } from '../packages/contracts/connectors.ts';
import { inboxItem, scheduleInput } from '../packages/contracts/index.ts';
import { githubIssueStateRule, gmailReplyRule, watchTimezone } from '../packages/contracts/watches.ts';

test('connector, schedule and watch boundaries normalize and reject the same inputs', () => {
  for (const timezone of [calendarListEventsArgs.shape.timezone, scheduleInput.shape.timezone, watchTimezone]) {
    assert.equal(timezone.parse(' Asia/Singapore '), 'Asia/Singapore');
    for (const invalid of ['+08:00', '-03', 'Unknown/Zone']) assert.equal(timezone.safeParse(invalid).success, false);
  }
  for (const shape of [githubListIssuesArgs.shape, githubIssueStateRule.shape]) {
    for (const segment of [shape.owner, shape.repository]) {
      assert.equal(segment.parse(' halo.dev-1 '), 'halo.dev-1');
      for (const invalid of ['.', '..', 'a/b', 'a'.repeat(101)]) assert.equal(segment.safeParse(invalid).success, false);
    }
  }
  const last = Date.parse('9999-12-31T23:59:59.999Z');
  for (const timestamp of [scheduleInput.shape.endAt, gmailReplyRule.shape.deadlineAt]) {
    assert.equal(timestamp.parse(last), last);
    assert.equal(timestamp.safeParse(last + 1).success, false);
  }
  assert.equal(scheduleInput.shape.period.safeParse({ kind: 'once', at: last + 1 }).success, false);
});

test('inbox kinds select the corresponding required fields', () => {
  const id = randomUUID();
  const item = { id, runId: id, approvalId: null, time: 1, read: false };
  for (const kind of ['approval', 'result', 'failure', 'skipped']) {
    assert.deepEqual(inboxItem.parse({ ...item, kind }), { ...item, kind });
  }
  const notice = { ...item, runId: null, title: 'Test', body: 'Example' };
  const reminder = { ...notice, kind: 'reminder', scheduleId: id, dueAt: 1, snoozed: false };
  const watch = { ...notice, kind: 'watch', watchId: id, sourceAt: null, sourceUrl: null, eventKind: 'reply' };
  assert.deepEqual(inboxItem.parse(reminder), reminder);
  assert.deepEqual(inboxItem.parse(watch), watch);
  assert.equal(inboxItem.safeParse({ ...reminder, kind: 'watch' }).success, false);
  assert.equal(inboxItem.safeParse({ ...watch, kind: 'result' }).success, false);
});

test('initialization omits unused schedule skips and preserves legacy rows', (t) => {
  const fresh = new DatabaseSync(':memory:');
  const store = new Store(fresh);
  t.after(() => store.close());
  assert.equal(fresh.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'schedule_skips'").get(), undefined);
  const legacy = new DatabaseSync(':memory:');
  legacy.exec("CREATE TABLE schedule_skips(scheduleId TEXT, dueAt INTEGER, recordedAt INTEGER); INSERT INTO schedule_skips VALUES ('old', 1, 2)");
  const upgraded = new Store(legacy);
  t.after(() => upgraded.close());
  assert.equal(legacy.prepare('SELECT scheduleId FROM schedule_skips').get()?.scheduleId, 'old');
});
