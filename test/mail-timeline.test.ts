import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TimelineItem } from '../packages/contracts/index.ts';
import type { MailDraft } from '../packages/contracts/mail.ts';
import { placeMailDrafts } from '../apps/web/conversation/mail-timeline.ts';

function message(id: number, role: 'user' | 'assistant', runId?: string): TimelineItem {
  return { kind: 'message', id, role, text: `${role}-${id}`, ...(runId ? { runId } : {}) };
}

function draft(id: string, runId: string, state: MailDraft['state'], updatedAt: number): MailDraft {
  return {
    id,
    runId,
    threadId: '00000000-0000-4000-8000-000000000001',
    from: 'halo@example.com',
    to: ['alice@example.com'],
    subject: `Subject ${id}`,
    body: `Body ${id}`,
    version: 1,
    state,
    updatedAt,
    expiresAt: updatedAt + 86_400_000,
    approvedAt: state === 'submitted' ? updatedAt : null,
    messageId: state === 'submitted' ? `msg-${id}` : null,
    gmailThreadId: state === 'submitted' ? `thread-${id}` : null,
    error: null,
  };
}

test('places terminal and pending drafts after their originating run instead of the chat bottom', () => {
  const items = [
    message(1, 'user', 'run-1'),
    message(2, 'assistant', 'run-1'),
    message(3, 'user', 'run-2'),
    message(4, 'assistant', 'run-2'),
    message(5, 'user', 'run-3'),
    message(6, 'assistant', 'run-3'),
  ];
  // Server returns newest-first order.
  const drafts = [
    draft('d2', 'run-2', 'submitted', 200),
    draft('d1', 'run-1', 'rejected', 100),
  ];

  const placed = placeMailDrafts(items, drafts, { historyLoaded: true });

  assert.deepEqual([...placed.afterIndex.entries()], [
    [1, [drafts[1]]],
    [3, [drafts[0]]],
  ]);
  assert.deepEqual(placed.afterPartial, []);
  assert.equal(placed.earlierPendingCount, 0);
});

test('orders multiple drafts within the same run chronologically after that run last message', () => {
  const items = [
    message(1, 'user', 'run-1'),
    message(2, 'assistant', 'run-1'),
    message(3, 'user', 'run-1'),
    message(4, 'assistant', 'run-1'),
    message(5, 'user', 'run-2'),
  ];
  // Active/newest draft comes first from server.
  const newer = draft('d2', 'run-1', 'pending', 200);
  const older = draft('d1', 'run-1', 'stale', 100);

  const placed = placeMailDrafts(items, [newer, older], { historyLoaded: true });

  assert.deepEqual(placed.afterIndex.get(3)?.map((item) => item.id), ['d1', 'd2']);
  assert.equal(placed.earlierPendingCount, 1);
});

test('keeps a latest-turn pending draft free of an earlier-pending banner', () => {
  const items = [
    message(1, 'user', 'run-1'),
    message(2, 'assistant', 'run-1'),
  ];
  const pending = draft('d1', 'run-1', 'pending', 100);

  const placed = placeMailDrafts(items, [pending], { activeRunId: 'run-1', historyLoaded: true });

  assert.deepEqual(placed.afterIndex.get(1)?.map((item) => item.id), ['d1']);
  assert.equal(placed.earlierPendingCount, 0);
});

test('places active run drafts after partial reply while streaming', () => {
  const items = [
    message(1, 'user', 'run-1'),
    message(2, 'assistant', 'run-1'),
    message(3, 'user', 'run-2'),
  ];
  const activeDraft = draft('d2', 'run-2', 'pending', 200);
  const previousDraft = draft('d1', 'run-1', 'pending', 100);

  const placed = placeMailDrafts(items, [activeDraft, previousDraft], {
    activeRunId: 'run-2',
    hasPartial: true,
    historyLoaded: true,
  });

  assert.deepEqual(placed.afterIndex.get(1)?.map((item) => item.id), ['d1']);
  assert.deepEqual(placed.afterPartial.map((item) => item.id), ['d2']);
  assert.equal(placed.earlierPendingCount, 1);
});

test('does not dump drafts from unloaded earlier pages at the bottom, and only counts pending ones once loaded', () => {
  const items = [
    message(50, 'user', 'run-50'),
    message(51, 'assistant', 'run-50'),
  ];
  const unloadedPending = draft('d1', 'run-1', 'pending', 100);
  const unloadedSubmitted = draft('d2', 'run-2', 'submitted', 200);

  const beforeLoad = placeMailDrafts([], [unloadedPending, unloadedSubmitted], { historyLoaded: false });
  assert.equal(beforeLoad.afterIndex.size, 0);
  assert.equal(beforeLoad.earlierPendingCount, 0);

  const afterLoad = placeMailDrafts(items, [unloadedPending, unloadedSubmitted], { historyLoaded: true });
  assert.equal(afterLoad.afterIndex.size, 0);
  assert.equal(afterLoad.afterPartial.length, 0);
  assert.equal(afterLoad.earlierPendingCount, 1);
});
