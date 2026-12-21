import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { subscribeRunSnapshots } from '../apps/web/conversation/run-snapshots.ts';
import type { Run, RunView } from '../packages/contracts/index.ts';

const id = randomUUID();
const threadId = randomUUID();
function snapshot(overrides: Partial<Run> = {}, partial = '') {
  return {
    run: {
      id, threadId, prompt: 'hello', status: 'running', createdAt: 1, updatedAt: 2, revision: 1,
      attemptId: 1, cancelRequested: false, error: null, retryOf: null, trigger: 'manual', ...overrides,
    },
    items: [], partial, artifacts: [], cursor: null,
  };
}

function fixture(t: TestContext, initial = snapshot(), terminal = false) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sources: Source[] = [];
  class Source extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    constructor(url: string) {
      super();
      assert.equal(url, '/api/runs/' + id + '/events');
      sources.push(this);
    }
    send(data: string) { this.dispatchEvent(new MessageEvent('snapshot', { data })); }
    fail(state: number) { this.readyState = state; this.dispatchEvent(new Event('error')); }
    close() { this.readyState = Source.CLOSED; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Source });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original);
    else Reflect.deleteProperty(globalThis, 'EventSource');
  });
  const views: RunView[] = [];
  const connections: string[] = [];
  const errors: string[] = [];
  const state = { minimum: 1, response: initial };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(state.response));
  const stop = subscribeRunSnapshots(id, {
    terminal, minimumRevision: () => state.minimum, setView: view => views.push(view),
    setConnection: value => connections.push(value), setError: value => errors.push(value),
  });
  t.after(stop);
  return { views, connections, errors, sources, state, fetch, stop };
}

test('only current run snapshots advance revision and attempt, including partial updates', async (t) => {
  const { views, sources, errors, state, connections } = fixture(t);
  await setImmediate();
  const source = sources[0]!;
  source.send('{');
  assert.ok(errors.at(-1));
  state.minimum = 2;
  source.send(JSON.stringify(snapshot({ revision: 1, attemptId: 4 })));
  source.send(JSON.stringify(snapshot({ id: randomUUID(), revision: 9 })));
  source.send(JSON.stringify(snapshot({ revision: 3, attemptId: 3 }, 'a')));
  source.send(JSON.stringify(snapshot({ revision: 2, attemptId: 3 })));
  source.send(JSON.stringify(snapshot({ revision: 3, attemptId: 2 })));
  source.send(JSON.stringify(snapshot({ revision: 3, attemptId: 3 }, 'ab')));
  source.send(JSON.stringify(snapshot({ revision: 3, attemptId: 3, status: 'succeeded' })));
  source.send(JSON.stringify(snapshot({ revision: 4, attemptId: 5 })));
  assert.equal(source.readyState, 2);
  source.fail(2);
  assert.deepEqual(views.map(view => view.partial), ['', 'a', 'ab', '']);
  assert.equal(views.at(-1)?.run.status, 'succeeded');
  assert.equal(connections.at(-1), 'connected');
  assert.equal(errors.at(-1), '');
});

test('automatic SSE reconnects stay on one stream and a closed stream reloads once', async (t) => {
  const { sources, fetch, connections, stop } = fixture(t);
  await setImmediate();
  const source = sources[0]!;
  source.fail(0);
  t.mock.timers.tick(3200);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(connections.at(-1), 'reconnecting');
  source.fail(2);
  source.fail(2);
  t.mock.timers.tick(3200);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(sources.length, 2);
  sources[1]!.fail(2);
  stop();
  t.mock.timers.tick(3200);
  assert.equal(fetch.mock.callCount(), 2);
});

test('terminal GET closes the loading phase without opening an event stream', async (t) => {
  const { sources, connections, views } = fixture(t, snapshot({ status: 'failed' }));
  await setImmediate();
  assert.equal(sources.length, 0);
  assert.deepEqual(connections, ['connected']);
  assert.equal(views[0]?.run.status, 'failed');
});

test('cleanup ignores an in-flight GET even if the transport resolves after abort', async (t) => {
  const { sources, views, stop } = fixture(t);
  stop();
  await setImmediate();
  assert.deepEqual(views, []);
  assert.equal(sources.length, 0);
});

test('a closed stream reloads terminal status without creating another stream', async (t) => {
  const { state, sources, views } = fixture(t);
  await setImmediate();
  state.response = snapshot({ status: 'cancelled' });
  sources[0]!.fail(2);
  t.mock.timers.tick(3200);
  await setImmediate();
  assert.equal(views.at(-1)?.run.status, 'cancelled');
  assert.equal(sources.length, 1);
});

test('a known terminal run never subscribes to stale active data', async (t) => {
  const { sources, views } = fixture(t, snapshot(), true);
  await setImmediate();
  assert.deepEqual(views, []);
  assert.equal(sources.length, 0);
});

test('a transient terminal GET failure recovers without subscribing or rerunning the task', async (t) => {
  const { state, fetch, sources, views, errors, connections } = fixture(t, snapshot(), true);
  await setImmediate();
  fetch.mock.mockImplementationOnce(async () => new Response('', { status: 503 }));
  t.mock.timers.tick(3200);
  await setImmediate();
  assert.equal(connections.at(-1), 'reconnecting');
  state.response = snapshot({ status: 'succeeded' });
  t.mock.timers.tick(3200);
  await setImmediate();
  assert.equal(views.at(-1)?.run.status, 'succeeded');
  assert.equal(errors.at(-1), '');
  assert.equal(connections.at(-1), 'connected');
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(sources.length, 0);
});

test('terminal reloads stop after two retries and leave an actionable error', async (t) => {
  const { fetch, sources, errors } = fixture(t, snapshot(), true);
  for (let i = 0; i < 5; i++) {
    await setImmediate();
    t.mock.timers.tick(3200);
  }
  assert.equal(fetch.mock.callCount(), 3);
  assert.ok(errors.at(-1));
  assert.equal(sources.length, 0);
});

test('leaving a terminal run cancels pending reloads', async (t) => {
  const { fetch, stop, connections } = fixture(t, snapshot(), true);
  await setImmediate();
  assert.equal(connections.at(-1), 'reconnecting');
  stop();
  t.mock.timers.tick(3200);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
});
