import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeTimeline } from '../apps/web/conversation/timeline.ts';
import type { TimelineItem } from '../packages/contracts/index.ts';

test('persisted inputs replace placeholders and keep their position after the anchor', () => {
  const anchor = { kind: 'message', role: 'assistant', id: 4, text: 'first' } as const;
  const pending = { kind: 'message', role: 'user', id: -1, input: { id: 4, after: 4 }, text: 'pending' } as const;
  const saved = { ...pending, id: 8, text: 'saved' };
  const next = { ...pending, id: -2, input: { id: 5, after: 4 } };
  const reply = { ...anchor, id: 9, text: 'reply' };
  const history = [reply, next, pending, anchor];
  const merged = mergeTimeline(history, [saved]);
  assert.deepEqual(merged, [anchor, saved, next, reply]);
  assert.deepEqual(mergeTimeline(merged, history), merged);
  assert.equal(history[0], reply);
});

test('overlapping pages preserve superseded replies and merge tool progress by call ID', () => {
  const tool: TimelineItem = { kind: 'tool', id: -1, name: 'read', callId: 'a', text: '', state: 'running' };
  const done: TimelineItem = { ...tool, id: 1, text: 'done', state: 'done' };
  const other = { ...done, id: 2, callId: 'b' };
  const reply = { kind: 'message', id: 3, role: 'assistant', text: 'old' } as const;
  const old = { ...reply, superseded: true };
  const merged = mergeTimeline([tool, old], [reply, other, done]);
  assert.deepEqual(merged, [done, other, old]);
  assert.deepEqual(mergeTimeline(merged, [tool]), merged);
});
