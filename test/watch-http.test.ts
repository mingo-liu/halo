import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as modelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { automationSummary, connectorView, inboxItem, run, runView, thread, watchEventsPage, watchView } from '../packages/contracts/index.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { configureModel } from './fixtures/model-settings.ts';

const headers = { 'x-halo-request': '1' };

test('HTTP watch lifecycle: GitHub issue polling, inbox delivery, snooze rejection, isolated 404, export, and 200 delete', async (t) => {
  let issueState: 'open' | 'closed' | '404' = 'open';
  let githubCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const href = String(url);
    if (href === 'https://api.github.com/user') {
      return Response.json({ login: 'octocat' });
    }
    if (href === 'https://api.github.com/repos/octocat/halo/issues/42') {
      githubCalls += 1;
      if (issueState === '404') return new Response('Not Found', { status: 404 });
      return Response.json({
        id: 4200,
        node_id: 'I_4200',
        number: 42,
        state: issueState,
        state_reason: issueState === 'closed' ? 'completed' : null,
        updated_at: '2026-12-17T08:00:00Z',
      });
    }
    throw new Error(`Unexpected fetch: ${href}`);
  });

  const root = await mkdtemp(join(tmpdir(), 'halo-watch-http-'));
  const server = await createServer(readConfig({
    HALO_DATA_DIR: join(root, 'data'),
    HALO_WORKSPACE_DIR: join(root, 'workspace'),
  }));
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  // Connect GitHub with PAT while permission is still default 'ask'.
  const connRes = await server.inject({ method: 'PUT', url: '/api/connectors/github/token', headers, payload: { token: 'ghp_testtoken123456' } });
  assert.equal(connRes.statusCode, 200);

  const key = randomUUID();
  const payload = {
    key,
    input: {
      title: '关注 #42',
      timezone: 'Asia/Singapore',
      intervalMinutes: 15,
      rule: { kind: 'github.issue_state', owner: 'octocat', repository: 'halo', number: 42 },
    },
  };
  const createdRes = await server.inject({ method: 'POST', url: '/api/watches', headers, payload });
  assert.equal(createdRes.statusCode, 201);
  const created = watchView.parse(createdRes.json());
  assert.equal(created.status, 'pending');
  assert.equal(created.canEnable, false);

  // Idempotent replay with same key returns same watch; changed input returns 409.
  const replayRes = await server.inject({ method: 'POST', url: '/api/watches', headers, payload });
  assert.equal(watchView.parse(replayRes.json()).id, created.id);
  const conflictRes = await server.inject({ method: 'POST', url: '/api/watches', headers, payload: { key, input: { ...payload.input, title: 'Other' } } });
  assert.equal(conflictRes.statusCode, 409);

  // Cannot enable under 'ask' (zero background reads).
  const blockedEnable = await server.inject({
    method: 'POST',
    url: `/api/watches/${created.id}/enable`,
    headers,
    payload: { expectedVersion: created.version, serviceRevision: created.currentServiceRevision },
  });
  assert.equal(blockedEnable.statusCode, 409);
  assert.equal(githubCalls, 0);

  // Grant 'allow' for github and enable!
  assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { github: 'allow' } })).statusCode, 200);
  const refreshed = watchView.parse((await server.inject({ url: `/api/watches/${created.id}` })).json());
  assert.equal(refreshed.canEnable, true);

  const enableRes = await server.inject({
    method: 'POST',
    url: `/api/watches/${created.id}/enable`,
    headers,
    payload: { expectedVersion: refreshed.version, serviceRevision: refreshed.currentServiceRevision },
  });
  assert.equal(enableRes.statusCode, 202);

  // Wait for initial silent baseline.
  for (let i = 0; i < 40; i += 1) {
    const view = watchView.parse((await server.inject({ url: `/api/watches/${created.id}` })).json());
    if (view.lastSuccessAt !== null) break;
    await setTimeout(25);
  }
  assert.equal(githubCalls, 1);
  assert.equal(inboxItem.array().parse((await server.inject({ url: '/api/inbox' })).json()).length, 0);

  // Flip GitHub issue to closed and trigger immediate check!
  issueState = 'closed';
  const checkRes = await server.inject({ method: 'POST', url: `/api/watches/${created.id}/check`, headers });
  assert.equal(checkRes.statusCode, 202);

  let inbox = inboxItem.array().parse((await server.inject({ url: '/api/inbox' })).json());
  for (let i = 0; i < 40 && inbox.length === 0; i += 1) {
    await setTimeout(25);
    inbox = inboxItem.array().parse((await server.inject({ url: '/api/inbox' })).json());
  }
  assert.equal(inbox.length, 1);
  const watchNotice = inbox[0]!;
  assert.equal(watchNotice.kind, 'watch');
  assert.equal(watchNotice.runId, null);
  assert.equal(watchNotice.approvalId, null);
  assert.equal(watchNotice.read, false);

  // Snooze rejects watch inbox ID; markRead succeeds.
  assert.equal((await server.inject({ method: 'POST', url: `/api/inbox/${watchNotice.id}/snooze`, headers, payload: { minutes: 10 } })).statusCode, 404);
  assert.equal((await server.inject({ method: 'PATCH', url: `/api/inbox/${watchNotice.id}`, headers })).statusCode, 200);
  assert.equal(inboxItem.array().parse((await server.inject({ url: '/api/inbox' })).json())[0]?.read, true);

  // Export includes watch & watchEvent and omits subject/leases.
  const exported = await server.inject({ url: '/api/data/export', headers });
  assert.equal(exported.statusCode, 200);
  assert.match(exported.body, /"kind":"watch"/);
  assert.match(exported.body, /"kind":"watchEvent"/);
  assert.doesNotMatch(exported.body, /"leaseId"/);

  // Single-target 404 blocks watch WITHOUT polluting global GitHub connector health!
  issueState = '404';
  await server.inject({ method: 'POST', url: `/api/watches/${created.id}/check`, headers });
  for (let i = 0; i < 40; i += 1) {
    const view = watchView.parse((await server.inject({ url: `/api/watches/${created.id}` })).json());
    if (view.status === 'blocked') break;
    await setTimeout(25);
  }
  const blockedWatch = watchView.parse((await server.inject({ url: `/api/watches/${created.id}` })).json());
  assert.equal(blockedWatch.status, 'blocked');
  assert.equal(blockedWatch.statusReason, 'target_not_found');

  const ghConnector = connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json());
  assert.equal(ghConnector.connection.status, 'connected');

  const events = watchEventsPage.parse((await server.inject({ url: `/api/watches/${created.id}/events` })).json());
  assert.equal(events.items.length, 2);

  // Active/blocked cannot delete until cancelled; cancel -> delete returns 200 { ok: true } -> replay key returns 410.
  assert.equal((await server.inject({ method: 'DELETE', url: `/api/watches/${created.id}`, headers })).statusCode, 409);
  const cancelRes = await server.inject({
    method: 'POST',
    url: `/api/watches/${created.id}/cancel`,
    headers,
    payload: { expectedVersion: blockedWatch.version },
  });
  assert.equal(cancelRes.statusCode, 200);
  const delRes = await server.inject({ method: 'DELETE', url: `/api/watches/${created.id}`, headers });
  assert.equal(delRes.statusCode, 200);
  assert.deepEqual(delRes.json(), { ok: true });
  assert.equal((await server.inject({ method: 'POST', url: '/api/watches', headers, payload })).statusCode, 410);
});

for (const name of ['propose_watch', 'propose_follow_up']) {
test(`${name} creates one pending draft without starting external checks`, async (t) => {
  let modelCalls = 0;
  let step = 0;
  const fixture = modelServer(async (req, res) => {
    modelCalls += 1;
    for await (const _ of req) { /* consume */ }
    const first = step++ === 0;
    const delta = first
      ? {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: randomUUID(),
          type: 'function',
          function: {
            name,
            arguments: JSON.stringify({
              kind: 'github.issue_state',
              [name === 'propose_watch' ? 'title' : 'goal']: '关注 Halo #88',
              owner: 'octo',
              repository: 'halo',
              number: 88,
            }),
          },
        }],
      }
      : { role: 'assistant', content: '已创建待启用关注草案（尚未启用），请到持续关注中手动确认启用。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: ' + JSON.stringify({
        id: 'watch-propose',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'custom-model',
        choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
      }) + '\n\ndata: [DONE]\n\n',
    );
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const addr = fixture.address();
  assert.ok(addr && typeof addr === 'object');

  const root = await mkdtemp(join(tmpdir(), 'halo-watch-tool-'));
  const server = await createServer(readConfig({
    HALO_DATA_DIR: join(root, 'data'),
    HALO_WORKSPACE_DIR: join(root, 'workspace'),
  }));
  t.after(async () => {
    await server.close();
    fixture.close();
    await rm(root, { recursive: true, force: true });
  });

  await configureModel(server, {
    model: 'custom-model',
    api: 'chat-completions',
    apiKey: 'fixture-key',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
  });

  const chat = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Watch chat' } })).json());
  const submitted = run.parse((await server.inject({
    method: 'POST',
    url: `/api/threads/${chat.id}/runs`,
    headers,
    payload: { key: randomUUID(), prompt: '帮我关注 octo/halo 的 #88 issue 状态变化' },
  })).json());

  for (let i = 0; i < 150; i += 1) {
    const view = runView.parse((await server.inject({ url: `/api/runs/${submitted.id}` })).json());
    if (view.run.status === 'succeeded') {
      const watches = watchView.array().parse((await server.inject({ url: '/api/watches' })).json());
      if (name === 'propose_follow_up') {
        assert.equal(watches.length, 0);
        const list = automationSummary.array().parse((await server.inject('/api/automations')).json());
        assert.equal(list.length, 1);
        assert.equal(list[0]?.kind, 'follow_up');
        assert.equal(list[0]?.item.status, 'pending');
        assert.equal(list[0]?.item.sourceRunId, submitted.id);
        assert.equal(modelCalls, 2);
        return;
      }
      assert.equal(watches.length, 1);
      assert.equal(watches[0]?.status, 'pending');
      assert.equal(watches[0]?.sourceRunId, submitted.id);
      assert.equal(watches[0]?.lastAttemptAt, null);
      assert.equal(modelCalls, 2); // Only initial chat turn + tool-result reply, zero watch calls.
      return;
    }
    await setTimeout(50);
  }
  assert.fail(name + ' run timed out');
});
}
