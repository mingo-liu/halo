import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { timing } from '../apps/server/agent/schedule-tools.ts';
import { watchTools } from '../apps/server/agent/watch-tools.ts';
import { Store } from '../apps/server/storage/store.ts';
import { fileExtension, gmailReplyRule, scheduleInput, uploadFile } from '../packages/contracts/index.ts';
import { memoryArchive, memoryImport } from '../packages/contracts/data.ts';
import { workspaceFile, workspaceFileUpdate } from '../packages/contracts/workspace.ts';

test('file, archive and watch contracts validate normalized values', () => {
  for (const name of ['.', '..', 'txt', '.txt']) assert.equal(fileExtension(name), '');
  for (const name of ['.', '..']) assert.equal(uploadFile.safeParse({ name, data: 'YWJj' }).success, false);
  assert.equal(fileExtension('notes.MD'), 'md');
  const memory = { version: 1, notes: [] };
  assert.equal(memoryArchive.safeParse(memory).success, false);
  assert.equal(memoryImport.safeParse({ key: randomUUID(), memory }).success, false);
  const version = '0'.repeat(64);
  assert.equal(workspaceFileUpdate.safeParse({ version, content: '中'.repeat(11000) }).success, false);
  assert.equal(workspaceFile.safeParse({ name: 'SOUL.md', version, content: '中'.repeat(3000) }).success, false);
  assert.equal(workspaceFileUpdate.safeParse({ version, content: 'é'.repeat(16384) }).success, true);
  const rule = gmailReplyRule.parse({ kind: 'gmail.reply', threadId: 'a', sentMessageId: 'b', from: ' A@example.com ' });
  assert.equal(rule.from, 'a@example.com');
});

test('schedule and watch offsets are bounded and a retry uses the original input time', async (t) => {
  const base = Date.now() - 60_000;
  const period = scheduleInput.shape.period.parse({ kind: 'weekdays', days: [3, 3, 1] });
  assert.deepEqual(period, { kind: 'weekdays', days: [3, 1] });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const original = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: 'watch', timezone: 'UTC' }, base);
  store.finishRun(original, 'failed', 'test');
  const retry = store.retryRun(original.id, randomUUID(), 0);
  store.dispatchAttempt(store.createAttempt(retry.id, 0), 1);
  const tool = watchTools(store, () => store.getRun(retry.id)!)[0]!;
  const propose = (deadline: string) => Reflect.apply(tool.execute, tool, [
    { kind: 'gmail.reply', title: 'reply', threadId: 't', sentMessageId: 'm', deadline }, { taskId: 1, conversationId: 1 },
  ]);
  for (const offset of ['+0m', '+525601m', '+8761h', '+366d 12:00', '+' + '9'.repeat(400) + 'h']) {
    assert.throws(() => timing(offset, 'UTC', base), { statusCode: 400 });
    await assert.rejects(propose(offset), { statusCode: 400 });
  }
  await assert.rejects(propose('+0d'), { statusCode: 400 });
  await propose('+1h');
  assert.equal(JSON.parse(store.toolReceipt(1)!).rule.deadlineAt, base + 3_600_000);
});
