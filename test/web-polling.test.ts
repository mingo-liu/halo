import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Run, Thread } from '../packages/contracts/index.ts';
import { threadSyncKey } from '../apps/web/conversation/thread-sync.ts';
import { startVisibilityPolling } from '../apps/web/shared/polling.ts';
import type { VisibilityTarget } from '../apps/web/shared/polling.ts';

const THREAD_A = '11111111-1111-4111-8111-111111111111';
const THREAD_B = '22222222-2222-4222-8222-222222222222';
const RUN_1 = '33333333-3333-4333-8333-333333333333';
const RUN_2 = '44444444-4444-4444-8444-444444444444';

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: THREAD_A,
    title: 'Test thread',
    createdAt: 1_000,
    updatedAt: 2_000,
    kind: 'chat',
    pinned: false,
    archived: false,
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: RUN_1,
    threadId: THREAD_A,
    prompt: 'hello',
    status: 'succeeded',
    createdAt: 1_000,
    updatedAt: 2_000,
    cancelRequested: false,
    error: null,
    retryOf: null,
    trigger: 'manual',
    revision: 1,
    appliedRevision: 1,
    attemptId: 1,
    retryCount: 0,
    maxRetries: 2,
    nextRetryAt: null,
    deadlineAt: null,
    lastErrorCode: null,
    ...overrides,
  };
}

function createFakeVisibility(initial: DocumentVisibilityState = 'visible'): VisibilityTarget & {
  setState(next: DocumentVisibilityState): void;
  listenerCount(): number;
} {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get visibilityState() { return state; },
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
    setState(next) {
      state = next;
      for (const listener of listeners) listener();
    },
    listenerCount() { return listeners.size; },
  };
}

test('threadSyncKey is stable across fresh object and array references when idle', () => {
  assert.equal(threadSyncKey(undefined, []), '');

  const thread1 = makeThread();
  const thread2 = makeThread();
  const runs1 = [makeRun(), makeRun({ id: RUN_2, threadId: THREAD_B, status: 'succeeded' })];
  const runs2 = [makeRun(), makeRun({ id: RUN_2, threadId: THREAD_B, status: 'succeeded' })];

  assert.notEqual(thread1, thread2);
  assert.notEqual(runs1, runs2);
  assert.equal(threadSyncKey(thread1, runs1), threadSyncKey(thread2, runs2));
});

test('threadSyncKey changes on selected thread id or updatedAt changes', () => {
  const runs = [makeRun()];
  const base = threadSyncKey(makeThread(), runs);

  assert.notEqual(threadSyncKey(makeThread({ id: THREAD_B }), runs), base);
  assert.notEqual(threadSyncKey(makeThread({ updatedAt: 2_500 }), runs), base);
});

test('threadSyncKey changes when a run on the selected thread updates', () => {
  const thread = makeThread();
  const base = threadSyncKey(thread, [makeRun()]);

  assert.notEqual(threadSyncKey(thread, [makeRun({ status: 'running' })]), base);
  assert.notEqual(threadSyncKey(thread, [makeRun({ revision: 2 })]), base);
  assert.notEqual(threadSyncKey(thread, [makeRun({ updatedAt: 3_000 })]), base);
  assert.notEqual(threadSyncKey(thread, []), base);
});

test('threadSyncKey changes when a background run appears or transitions status', () => {
  const thread = makeThread();
  const base = threadSyncKey(thread, [makeRun()]);
  const queued = threadSyncKey(thread, [makeRun(), makeRun({ id: RUN_2, threadId: THREAD_B, status: 'queued' })]);
  const running = threadSyncKey(thread, [makeRun(), makeRun({ id: RUN_2, threadId: THREAD_B, status: 'running' })]);
  const succeeded = threadSyncKey(thread, [makeRun(), makeRun({ id: RUN_2, threadId: THREAD_B, status: 'succeeded' })]);

  assert.notEqual(queued, base);
  assert.notEqual(running, queued);
  assert.notEqual(succeeded, running);
});

test('startVisibilityPolling pauses while hidden and resumes immediately when visible', async () => {
  const target = createFakeVisibility('visible');
  let calls = 0;

  const stop = startVisibilityPolling({
    intervalMs: 25,
    target,
    poll: async () => { calls += 1; },
  });

  try {
    assert.equal(calls, 1);
    assert.equal(target.listenerCount(), 1);

    target.setState('hidden');
    const callsWhenHidden = calls;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(calls, callsWhenHidden);

    target.setState('visible');
    assert.equal(calls, callsWhenHidden + 1);

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(calls >= callsWhenHidden + 2);
  } finally {
    stop();
  }
  assert.equal(target.listenerCount(), 0);
});

test('startVisibilityPolling skips overlapping ticks while a poll is in flight', async () => {
  const target = createFakeVisibility('visible');
  let calls = 0;
  let release: (() => void) | undefined;

  const stop = startVisibilityPolling({
    intervalMs: 15,
    target,
    poll: () => {
      calls += 1;
      return new Promise<void>((resolve) => { release = resolve; });
    },
  });

  try {
    assert.equal(calls, 1);
    await new Promise((resolve) => setTimeout(resolve, 55));
    assert.equal(calls, 1);

    release?.();
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.ok(calls >= 2);
  } finally {
    release?.();
    stop();
  }
});

test('startVisibilityPolling waits until visible when started in a hidden tab', () => {
  const target = createFakeVisibility('hidden');
  let calls = 0;

  const stop = startVisibilityPolling({
    intervalMs: 25,
    target,
    poll: async () => { calls += 1; },
  });

  try {
    assert.equal(calls, 0);
    target.setState('visible');
    assert.equal(calls, 1);
  } finally {
    stop();
  }
});

test('switching polling intervals skips an extra request but still refreshes on visibility', () => {
  const target = createFakeVisibility();
  let calls = 0;
  const stop = startVisibilityPolling({ target, intervalMs: 15000, immediate: false, poll: async () => { calls++; } });
  try {
    assert.equal(calls, 0);
    target.setState('hidden');
    target.setState('visible');
    assert.equal(calls, 1);
  } finally { stop(); }
});
