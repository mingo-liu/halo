import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import Fastify from 'fastify';
import { createProvider } from '@earendil-works/pi-ai/models';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import type { AuthInteraction, Credential, Provider } from '@earendil-works/pi-ai';
import { readConfig } from '../apps/server/config.ts';
import { ModelAuthSessions } from '../apps/server/models/auth-sessions.ts';
import { registerModelRoutes } from '../apps/server/models/routes.ts';
import { ModelService } from '../apps/server/models/service.ts';
import { Store } from '../apps/server/storage/store.ts';
import { authSession } from '../packages/contracts/providers.ts';
import type { AuthSession } from '../packages/contracts/providers.ts';

const fixtureModel = {
  id: 'fixture',
  name: 'Fixture',
  api: 'openai-responses',
  provider: 'fixture-oauth',
  baseUrl: 'https://fixture.invalid/v1',
  input: ['text' as const],
  reasoning: false,
  contextWindow: 32768,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

type OAuthCredential = Extract<Credential, { type: 'oauth' }>;

function createOAuthProvider(login: (interaction: AuthInteraction) => Promise<OAuthCredential>): Provider {
  return createProvider({
    id: 'fixture-oauth',
    name: 'Fixture OAuth',
    models: [fixtureModel],
    api: openAIResponsesApi(),
    auth: {
      oauth: {
        name: 'Fixture OAuth',
        isSubscription: true,
        login,
        async refresh(credential) { return credential; },
        async toAuth(credential) { return { apiKey: credential.access }; },
      },
    },
  });
}

async function setupRouteServer(t: TestContext, login: (interaction: AuthInteraction) => Promise<OAuthCredential>) {
  const directory = await mkdtemp(join(os.tmpdir(), 'halo-auth-sse-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const config = readConfig({ HALO_DATA_DIR: directory });
  const service = new ModelService(store, config, [createOAuthProvider(login)]);
  const server = Fastify();
  registerModelRoutes(server, () => service);
  await server.listen({ port: 0, host: '127.0.0.1' });
  const address = server.server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    await server.close();
    await service.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { server, service, baseUrl: `http://127.0.0.1:${address.port}` };
}

function createSseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue: AuthSession[] = [];
  let eof = false;

  async function nextSnapshot(): Promise<AuthSession | null> {
    while (true) {
      if (queue.length > 0) return queue.shift()!;
      if (eof) return null;
      const chunk = await reader.read();
      if (chunk.done) {
        eof = true;
        return queue.shift() ?? null;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary === -1) break;
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const lines = frame.split('\n');
        const eventLine = lines.find((line) => line.startsWith('event: '));
        const dataLine = lines.find((line) => line.startsWith('data: '));
        if (eventLine === 'event: snapshot' && dataLine) {
          queue.push(authSession.parse(JSON.parse(dataLine.slice(6))));
        }
      }
    }
  }

  return { nextSnapshot, cancel: () => reader.cancel() };
}

async function waitForCondition(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await setTimeout(10);
  }
  throw new Error('Timed out waiting for condition');
}

test('ModelAuthSessions notifies subscribers on state transitions and clears listeners on terminal state', async (t) => {
  const sessions = new ModelAuthSessions();
  t.after(async () => { await sessions.close(); });

  const startedGate = Promise.withResolvers<AuthInteraction>();
  const finishGate = Promise.withResolvers<void>();

  const initial = sessions.start('fixture-oauth', async (interaction) => {
    startedGate.resolve(interaction);
    const code = await interaction.prompt({ type: 'manual_code', message: 'Enter code' });
    assert.equal(code, 'ok-code');
    await finishGate.promise;
    return { type: 'oauth', access: 'access-token', refresh: 'refresh-token', expires: Date.now() + 60_000 };
  }, async () => {});

  const snapshots: AuthSession[] = [];
  const throwingCalls: number[] = [];
  const unsubscribe = sessions.subscribe(initial.id, (view) => { snapshots.push(view); });
  sessions.subscribe(initial.id, () => { throwingCalls.push(1); throw new Error('broken listener'); });
  assert.equal(sessions.listenerCount(initial.id), 2);

  const interaction = await startedGate.promise;
  // Wait for prompt emission (occurs synchronously inside interaction.prompt).
  await waitForCondition(() => snapshots.some((view) => view.prompt !== null));
  assert.equal(throwingCalls.length, 1);
  // Broken listener was automatically evicted without blocking healthy listeners.
  assert.equal(sessions.listenerCount(initial.id), 1);

  interaction.notify({ type: 'auth_url', url: 'https://fixture.invalid/auth' });
  assert.equal(snapshots.at(-1)?.events.at(-1)?.type, 'auth_url');

  const promptId = snapshots.find((view) => view.prompt !== null)!.prompt!.id;
  sessions.answer(initial.id, promptId, 'ok-code');
  assert.equal(snapshots.at(-1)?.prompt, null);

  finishGate.resolve();
  await waitForCondition(() => snapshots.at(-1)?.status === 'succeeded');
  assert.deepEqual(snapshots.at(-1)?.events, []);
  assert.equal(snapshots.at(-1)?.prompt, null);
  assert.equal(sessions.listenerCount(initial.id), 0);

  // Subscribing to an already-terminal session does not register a listener.
  const noop = sessions.subscribe(initial.id, () => {});
  assert.equal(sessions.listenerCount(initial.id), 0);
  noop();
  unsubscribe();
});

test('OAuth SSE route sends immediate initial state, pushes transitions without polling, and closes on completion', async (t) => {
  const ready = Promise.withResolvers<AuthInteraction>();
  const proceedToPrompt = Promise.withResolvers<void>();
  const proceedToFinish = Promise.withResolvers<void>();

  const { server, service, baseUrl } = await setupRouteServer(t, async (interaction) => {
    ready.resolve(interaction);
    await proceedToPrompt.promise;
    const code = await interaction.prompt({ type: 'manual_code', message: 'Paste callback code' });
    assert.equal(code, 'code-123');
    await proceedToFinish.promise;
    return { type: 'oauth', access: 'secret-access', refresh: 'secret-refresh', expires: Date.now() + 60_000 };
  });

  const started = authSession.parse((await server.inject({
    method: 'POST',
    url: '/api/providers/fixture-oauth/auth',
    payload: { type: 'oauth', values: {} },
  })).json());

  const interaction = await ready.promise;

  const response = await fetch(`${baseUrl}/api/provider-auth/${started.id}/events`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const sse = createSseReader(response.body!);

  const first = await sse.nextSnapshot();
  assert.ok(first);
  assert.equal(first.status, 'pending');
  assert.deepEqual(first.events, []);
  assert.equal(first.prompt, null);
  assert.equal(service.sessions.listenerCount(started.id), 1);

  const notifyAt = performance.now();
  interaction.notify({ type: 'auth_url', url: 'https://fixture.invalid/authorize' });
  const afterNotify = await sse.nextSnapshot();
  const notifyLatencyMs = performance.now() - notifyAt;
  assert.ok(afterNotify);
  assert.equal(afterNotify.events.length, 1);
  assert.equal(afterNotify.events[0]?.type, 'auth_url');
  assert.ok(notifyLatencyMs < 150, `Expected event-driven push, got ${notifyLatencyMs}ms`);

  proceedToPrompt.resolve();
  const afterPrompt = await sse.nextSnapshot();
  assert.ok(afterPrompt?.prompt);
  assert.equal(afterPrompt.prompt.value.type, 'manual_code');

  const answerResponse = await server.inject({
    method: 'POST',
    url: `/api/provider-auth/${started.id}/answer`,
    payload: { promptId: afterPrompt.prompt.id, value: 'code-123' },
  });
  assert.equal(answerResponse.statusCode, 200);

  const afterAnswer = await sse.nextSnapshot();
  assert.ok(afterAnswer);
  assert.equal(afterAnswer.prompt, null);
  assert.equal(afterAnswer.status, 'pending');

  proceedToFinish.resolve();
  const terminal = await sse.nextSnapshot();
  assert.ok(terminal);
  assert.equal(terminal.status, 'succeeded');
  assert.deepEqual(terminal.events, []);
  assert.equal(terminal.prompt, null);

  // Stream must close cleanly after terminal state.
  assert.equal(await sse.nextSnapshot(), null);
  assert.equal(service.sessions.listenerCount(started.id), 0);

  // Connecting after terminal state sends final snapshot immediately and closes without registering listeners.
  const replayResponse = await fetch(`${baseUrl}/api/provider-auth/${started.id}/events`);
  assert.equal(replayResponse.status, 200);
  const replaySse = createSseReader(replayResponse.body!);
  const replayed = await replaySse.nextSnapshot();
  assert.equal(replayed?.status, 'succeeded');
  assert.equal(await replaySse.nextSnapshot(), null);
  assert.equal(service.sessions.listenerCount(started.id), 0);
});

test('OAuth SSE route pushes failure and cancellation terminal states and closes cleanly', async (t) => {
  let mode: 'fail' | 'cancel' = 'fail';
  let gate = Promise.withResolvers<void>();

  const { server, service, baseUrl } = await setupRouteServer(t, async (interaction) => {
    if (mode === 'fail') {
      await gate.promise;
      throw new Error('oauth failed');
    }
    await interaction.prompt({ type: 'text', message: 'Waiting to be cancelled' });
    return { type: 'oauth', access: 'unused', refresh: 'unused', expires: Date.now() + 60_000 };
  });

  // Failure path
  const failing = authSession.parse((await server.inject({
    method: 'POST',
    url: '/api/providers/fixture-oauth/auth',
    payload: { type: 'oauth', values: {} },
  })).json());

  const failResponse = await fetch(`${baseUrl}/api/provider-auth/${failing.id}/events`);
  const failSse = createSseReader(failResponse.body!);
  assert.equal((await failSse.nextSnapshot())?.status, 'pending');
  assert.equal(service.sessions.listenerCount(failing.id), 1);

  gate.resolve();
  const failed = await failSse.nextSnapshot();
  assert.equal(failed?.status, 'failed');
  assert.equal(await failSse.nextSnapshot(), null);
  assert.equal(service.sessions.listenerCount(failing.id), 0);

  // Cancellation path
  mode = 'cancel';
  gate = Promise.withResolvers<void>();
  const cancelling = authSession.parse((await server.inject({
    method: 'POST',
    url: '/api/providers/fixture-oauth/auth',
    payload: { type: 'oauth', values: {} },
  })).json());

  const cancelResponse = await fetch(`${baseUrl}/api/provider-auth/${cancelling.id}/events`);
  const cancelSse = createSseReader(cancelResponse.body!);
  const initialCancel = await cancelSse.nextSnapshot();
  assert.equal(initialCancel?.status, 'pending');
  assert.equal(service.sessions.listenerCount(cancelling.id), 1);

  const deleted = await server.inject({ method: 'DELETE', url: `/api/provider-auth/${cancelling.id}` });
  assert.equal(deleted.statusCode, 200);

  let finalCancel = await cancelSse.nextSnapshot();
  while (finalCancel && finalCancel.status === 'pending') {
    finalCancel = await cancelSse.nextSnapshot();
  }
  assert.equal(finalCancel?.status, 'cancelled');
  assert.equal(finalCancel?.prompt, null);
  assert.deepEqual(finalCancel?.events, []);
  assert.equal(await cancelSse.nextSnapshot(), null);
  assert.equal(service.sessions.listenerCount(cancelling.id), 0);
});

test('OAuth SSE route unsubscribes and cleans up listeners on client abort/disconnect', async (t) => {
  const ready = Promise.withResolvers<AuthInteraction>();

  const { server, service, baseUrl } = await setupRouteServer(t, async (interaction) => {
    ready.resolve(interaction);
    await interaction.prompt({ type: 'text', message: 'Wait forever' });
    return { type: 'oauth', access: 'unused', refresh: 'unused', expires: Date.now() + 60_000 };
  });

  const started = authSession.parse((await server.inject({
    method: 'POST',
    url: '/api/providers/fixture-oauth/auth',
    payload: { type: 'oauth', values: {} },
  })).json());

  const interaction = await ready.promise;
  const abortController = new AbortController();
  const response = await fetch(`${baseUrl}/api/provider-auth/${started.id}/events`, { signal: abortController.signal });
  const sse = createSseReader(response.body!);

  const initial = await sse.nextSnapshot();
  assert.equal(initial?.status, 'pending');
  assert.equal(service.sessions.listenerCount(started.id), 1);

  abortController.abort();
  await sse.cancel().catch(() => undefined);
  await waitForCondition(() => service.sessions.listenerCount(started.id) === 0);
  assert.equal(service.sessions.listenerCount(started.id), 0);

  // Subsequent events after client disconnect must not throw or re-attach listeners.
  interaction.notify({ type: 'progress', message: 'Still running' });
  assert.equal(service.sessions.listenerCount(started.id), 0);
  service.sessions.cancel(started.id);
  assert.equal(service.sessions.listenerCount(started.id), 0);
});
