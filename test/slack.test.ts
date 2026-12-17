import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { SlackOAuth, slackCallbackPath, slackCredential, slackUserScopes } from '../apps/server/connectors/auth/slack-oauth.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { HttpError } from '../apps/server/errors.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView, permissions, run, runView, schedule, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';
import { configureModel } from './fixtures/model-settings.ts';

const origin = 'https://halo.example.com';
const oauth = {
  clientId: 'slack-fixture-client',
  clientSecret: 'slack-fixture-secret',
  callbackUrl: `${origin}${slackCallbackPath}`,
};
const headers = { 'x-halo-request': '1', origin, host: 'halo.example.com' };
const rotatingTokenResponse = {
  ok: true,
  authed_user: {
    id: 'U012345',
    scope: slackUserScopes.join(','),
    access_token: 'xoxe.xoxp-fixture-access',
    refresh_token: 'xoxe-1-fixture-refresh',
    expires_in: 43200,
  },
  team: { id: 'T012345', name: 'Acme Workspace' },
};
const nonRotatingTokenResponse = {
  ok: true,
  authed_user: {
    id: 'U999999',
    scope: slackUserScopes.join(','),
    access_token: 'xoxp-fixture-static-access',
  },
  team: { id: 'T999999', name: 'Static Workspace' },
};
const authTestResponse = {
  ok: true,
  team_id: 'T012345',
  user_id: 'U012345',
  team: 'Acme Workspace',
  user: 'alice',
};
const secrets = /slack-fixture-secret|xoxe\.xoxp-fixture|xoxe-1-fixture|xoxp-fixture-static/;

function mockSlack(
  t: TestContext,
  respond?: (url: URL, options?: RequestInit) => Response | Promise<Response> | undefined,
) {
  const original = globalThis.fetch;
  const requests: { url: URL; options?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== 'slack.com') return original(input, options);
    requests.push({ url, options });
    assert.equal(options?.redirect, 'error');
    const custom = respond?.(url, options);
    if (custom !== undefined) return custom;
    if (url.pathname === '/api/oauth.v2.access') {
      const form = new URLSearchParams(String(options?.body));
      if (form.get('grant_type') === 'refresh_token') {
        return Response.json({
          ok: true,
          access_token: 'xoxe.xoxp-fixture-refreshed',
          refresh_token: 'xoxe-1-fixture-refresh-2',
          expires_in: 43200,
          scope: slackUserScopes.join(','),
        });
      }
      return Response.json(rotatingTokenResponse);
    }
    if (url.pathname === '/api/auth.test') return Response.json(authTestResponse);
    if (url.pathname === '/api/conversations.list') {
      return Response.json({
        ok: true,
        channels: [
          {
            id: 'C100',
            name: 'general',
            is_private: false,
            num_members: 12,
            topic: { value: 'T'.repeat(600) },
            purpose: { value: 'Company announcements' },
          },
        ],
        response_metadata: { next_cursor: 'cursor-page-2' },
      });
    }
    if (url.pathname === '/api/conversations.history') {
      return Response.json({
        ok: true,
        messages: [
          {
            ts: '1700000001.000100',
            user: 'U012345',
            text: 'H'.repeat(4500),
            thread_ts: '1700000001.000100',
            reply_count: 2,
          },
        ],
        has_more: true,
        response_metadata: { next_cursor: 'hist-cursor-2' },
      });
    }
    if (url.pathname === '/api/conversations.replies') {
      return Response.json({
        ok: true,
        messages: [
          { ts: '1700000001.000100', user: 'U012345', text: 'Parent message', thread_ts: '1700000001.000100' },
          { ts: '1700000002.000200', user: 'U022222', text: 'Thread reply', thread_ts: '1700000001.000100' },
        ],
        has_more: false,
      });
    }
    if (url.pathname === '/api/search.messages') {
      return Response.json({
        ok: true,
        messages: {
          total: 1,
          paging: { page: 1, pages: 1 },
          matches: [
            {
              ts: '1700000001.000100',
              user: 'U012345',
              username: 'alice',
              text: 'S'.repeat(2500),
              channel: { id: 'C100', name: 'general' },
              permalink: 'https://acme.slack.com/archives/C100/p1700000001000100',
            },
          ],
        },
      });
    }
    if (url.pathname === '/api/chat.postMessage') {
      const body = z.object({ channel: z.string(), text: z.string(), thread_ts: z.string().optional() }).parse(JSON.parse(String(options?.body)));
      return Response.json({ ok: true, channel: body.channel, ts: '1700000099.000100' });
    }
    throw new Error(`Unexpected Slack API path: ${url.pathname}`);
  });
  return requests;
}

async function connectSlack(connectors: ConnectorManager) {
  const authorization = connectors.beginAuthorize('slack', origin);
  assert.equal(authorization.kind, 'redirect');
  const state = new URL(authorization.url).searchParams.get('state');
  assert.ok(state);
  await connectors.completeSlackAuthorization({ state, code: 'fixture-slack-code' }, authorization.cookie.split(';')[0]);
  return authorization;
}

test('Slack OAuth configuration is optional, requires both credentials, and enforces HTTPS HALO_ORIGIN', () => {
  assert.equal(readConfig({ HALO_DEMO: '1' }).slack, undefined);
  assert.equal(readConfig({ HALO_DEMO: '1', SLACK_CLIENT_ID: '', SLACK_CLIENT_SECRET: '' }).slack, undefined);

  const env = {
    HALO_DEMO: '1',
    HALO_ORIGIN: origin,
    SLACK_CLIENT_ID: oauth.clientId,
    SLACK_CLIENT_SECRET: oauth.clientSecret,
  };
  assert.deepEqual(readConfig(env).slack, oauth);

  assert.throws(() => readConfig({ ...env, SLACK_CLIENT_SECRET: '' }));
  assert.throws(() => readConfig({ HALO_DEMO: '1', SLACK_CLIENT_ID: oauth.clientId, SLACK_CLIENT_SECRET: oauth.clientSecret }), /HTTPS/);
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://halo.example.com' }), /HTTPS/);
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://127.0.0.1:8788' }), /HTTPS/);
});

test('Slack OAuth v2 binds state cookie, encrypts rotating tokens, verifies auth.test, and survives reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-oauth-'));
  let store = new Store(join(directory, 'app.sqlite'));
  let connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
  const requests = mockSlack(t);
  try {
    const authorization = connectors.beginAuthorize('slack', origin);
    assert.equal(authorization.kind, 'redirect');
    const url = new URL(authorization.url);
    const state = url.searchParams.get('state');
    assert.ok(state);
    assert.equal(url.origin, 'https://slack.com');
    assert.equal(url.pathname, '/oauth/v2/authorize');
    assert.equal(url.searchParams.get('client_id'), oauth.clientId);
    assert.equal(url.searchParams.get('redirect_uri'), oauth.callbackUrl);
    assert.equal(url.searchParams.get('user_scope'), slackUserScopes.join(','));
    assert.match(authorization.cookie, /^__Host-halo_slack_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    assert.doesNotMatch(authorization.url, secrets);

    const cookie = authorization.cookie.split(';')[0];
    await assert.rejects(connectors.completeSlackAuthorization({ state, code: 'fixture-code' }, undefined), /校验失败/);
    await assert.rejects(connectors.completeSlackAuthorization({ state: 'x'.repeat(43), code: 'fixture-code' }, cookie), /校验失败/);
    assert.equal(requests.length, 0);

    await connectors.completeSlackAuthorization({ state, code: 'fixture-code' }, cookie);
    assert.equal(requests.filter((r) => r.url.pathname === '/api/oauth.v2.access').length, 1);
    assert.equal(requests.filter((r) => r.url.pathname === '/api/auth.test').length, 1);

    const view = connectors.view('slack');
    assert.equal(view.connection.status, 'connected');
    if (view.connection.status === 'connected') {
      assert.equal(view.connection.accountLabel, 'Acme Workspace (alice)');
    }
    const account = store.connectors.getAccount('slack');
    assert.equal(account?.subject, 'T012345:U012345');
    assert.doesNotMatch(JSON.stringify(view), secrets);
    assert.doesNotMatch(JSON.stringify(account), secrets);

    // State is single-use.
    await assert.rejects(connectors.completeSlackAuthorization({ state, code: 'fixture-code' }, cookie), /校验失败/);

    // Reopen persistence.
    await connectors.close();
    store.close();
    store = new Store(join(directory, 'app.sqlite'));
    connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
    assert.equal((await connectors.check('slack')).connection.status, 'connected');
    assert.doesNotMatch((await readFile(join(directory, 'app.sqlite'))).toString(), secrets);

    // Unconfigured manager marks existing connection as error and blocks authorization.
    const unconfigured = new ConnectorManager(store, directory, { origin });
    assert.equal(unconfigured.view('slack').configured, false);
    assert.equal(unconfigured.view('slack').connection.status, 'error');
    assert.throws(() => unconfigured.beginAuthorize('slack', origin), /尚未配置/);
    await unconfigured.close();
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Slack OAuth v2 supports non-expiring user tokens without refresh calls', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-static-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
  const requests = mockSlack(t, (url) => {
    if (url.pathname === '/api/oauth.v2.access') return Response.json(nonRotatingTokenResponse);
    if (url.pathname === '/api/auth.test') {
      return Response.json({ ok: true, team_id: 'T999999', user_id: 'U999999', team: 'Static Workspace', user: 'bob' });
    }
    return undefined;
  });
  try {
    await connectSlack(connectors);
    const saved = store.connectors.getAccount('slack');
    assert.ok(saved);
    const decrypted = slackCredential.parse(JSON.parse(new ConnectorCredentials(directory).decrypt(saved.encryptedCredential)));
    assert.equal(decrypted.expiresAt, null);
    assert.equal(decrypted.refreshToken, undefined);

    // Advance time far into the future; non-expiring token should never trigger refresh.
    const future = Date.now() + 365 * 24 * 60 * 60_000;
    const clock = t.mock.method(Date, 'now', () => future);
    try {
      const checked = await connectors.check('slack');
      assert.equal(checked.connection.status, 'connected');
      if (checked.connection.status === 'connected') {
        assert.equal(checked.connection.accountLabel, 'Static Workspace (bob)');
      }
      assert.equal(requests.filter((r) => r.url.pathname === '/api/oauth.v2.access').length, 1);
    } finally {
      clock.mock.restore();
    }
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Slack rotating token refresh deduplicates concurrent calls and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-refresh-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
  let refreshes = 0;
  let refreshResponse: Promise<Response> | undefined;
  let failRefresh = false;

  mockSlack(t, (url, options) => {
    if (url.pathname !== '/api/oauth.v2.access') return undefined;
    const form = new URLSearchParams(String(options?.body));
    if (form.get('grant_type') === 'refresh_token') {
      refreshes += 1;
      if (failRefresh) return Response.json({ ok: false, error: 'invalid_refresh_token' });
      if (refreshResponse) return refreshResponse;
      return Response.json({
        ok: true,
        access_token: 'xoxe.xoxp-fixture-next',
        refresh_token: 'xoxe-1-fixture-next',
        expires_in: 43200,
      });
    }
    return Response.json({
      ...rotatingTokenResponse,
      authed_user: { ...rotatingTokenResponse.authed_user, expires_in: 1 },
    });
  });

  try {
    await connectSlack(connectors);
    const before = store.connectors.getAccount('slack')?.encryptedCredential;
    await Promise.all([connectors.check('slack'), connectors.check('slack')]);
    assert.equal(refreshes, 1);
    assert.notEqual(store.connectors.getAccount('slack')?.encryptedCredential, before);

    // Expire token and simulate invalid_refresh_token.
    const saved = store.connectors.getAccount('slack')!;
    const cipher = new ConnectorCredentials(directory);
    const cred = slackCredential.parse(JSON.parse(cipher.decrypt(saved.encryptedCredential)));
    store.connectors.saveAccount({ ...saved, encryptedCredential: cipher.encrypt(JSON.stringify({ ...cred, expiresAt: 0 })) });
    failRefresh = true;
    await assert.rejects(connectors.check('slack'), /授权已失效/);
    assert.equal(connectors.view('slack').connection.status, 'error');

    // Disconnect while refresh is in flight.
    failRefresh = false;
    let resolveRefresh!: (res: Response) => void;
    refreshResponse = new Promise((resolve) => { resolveRefresh = resolve; });
    const inFlight = connectors.check('slack');
    connectors.disconnectService('slack');
    resolveRefresh(Response.json({ ok: true, access_token: 'xoxe.xoxp-late', refresh_token: 'xoxe-1-late', expires_in: 43200 }));
    await assert.rejects(inFlight, /连接已更改/);
    assert.equal(connectors.view('slack').connection.status, 'disconnected');
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Slack OAuth errors (denial, expiry, ok:false, disconnect race) never establish a connection', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-errors-'));
  const store = new Store(':memory:');
  const connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
  let tokenReply: () => Response = () => Response.json({ ok: false, error: 'invalid_code' });

  mockSlack(t, (url) => {
    if (url.pathname === '/api/oauth.v2.access') return tokenReply();
    return undefined;
  });

  const begin = () => {
    const auth = connectors.beginAuthorize('slack', origin);
    assert.equal(auth.kind, 'redirect');
    return { state: new URL(auth.url).searchParams.get('state'), cookie: auth.cookie.split(';')[0] };
  };

  try {
    const denied = begin();
    await assert.rejects(connectors.completeSlackAuthorization({ state: denied.state, error: 'access_denied' }, denied.cookie), /已取消/);

    const expired = begin();
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now + 11 * 60_000);
    await assert.rejects(connectors.completeSlackAuthorization({ state: expired.state, code: 'code' }, expired.cookie), /已过期/);
    clock.mock.restore();

    const invalid = begin();
    await assert.rejects(connectors.completeSlackAuthorization({ state: invalid.state, code: 'code' }, invalid.cookie), /Slack 授权失败/);

    tokenReply = () => Response.json(rotatingTokenResponse);
    const raced = begin();
    const completing = connectors.completeSlackAuthorization({ state: raced.state, code: 'code' }, raced.cookie);
    connectors.disconnectService('slack');
    await assert.rejects(completing, /取代/);
    assert.equal(connectors.view('slack').connection.status, 'disconnected');
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Slack MCP server tools work end-to-end and map Slack HTTP 200 ok:false errors accurately', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-mcp-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { slack: oauth, origin });
  let forcedError: string | undefined;

  mockSlack(t, (url) => {
    if (forcedError && url.pathname !== '/api/oauth.v2.access' && url.pathname !== '/api/auth.test') {
      return Response.json({ ok: false, error: forcedError });
    }
    return undefined;
  });

  try {
    await connectSlack(connectors);

    const channels = JSON.parse(await connectors.callTool('slack', 'list_channels', { limit: 10 }));
    assert.equal(channels.resource, 'channels');
    assert.equal(channels.items[0].id, 'C100');
    assert.equal(channels.items[0].topic.length, 500);
    assert.equal(channels.nextCursor, 'cursor-page-2');

    const history = JSON.parse(await connectors.callTool('slack', 'get_channel_history', { channelId: 'C100', limit: 20, oldest: '1700000000.000000' }));
    assert.equal(history.resource, 'channel_history');
    assert.equal(history.items[0].text.length, 4000);
    assert.equal(history.items[0].textTruncated, true);
    assert.equal(history.nextCursor, 'hist-cursor-2');

    const replies = JSON.parse(await connectors.callTool('slack', 'get_thread_replies', { channelId: 'C100', threadTs: '1700000001.000100' }));
    assert.equal(replies.resource, 'thread_replies');
    assert.equal(replies.items.length, 2);

    const search = JSON.parse(await connectors.callTool('slack', 'search_messages', { query: 'launch', page: 1, count: 5 }));
    assert.equal(search.resource, 'search_messages');
    assert.equal(search.total, 1);
    assert.equal(search.items[0].text.length, 2000);
    assert.equal(search.items[0].textTruncated, true);

    const sent = JSON.parse(await connectors.callTool('slack', 'send_message', { channelId: 'C100', text: 'Hello from Halo', threadTs: '1700000001.000100' }));
    assert.deepEqual(sent, { resource: 'sent_message', ok: true, channel: 'C100', ts: '1700000099.000100' });

    const errorCases: [string, number][] = [
      ['invalid_auth', 401],
      ['token_revoked', 401],
      ['token_expired', 401],
      ['missing_scope', 403],
      ['not_in_channel', 403],
      ['channel_not_found', 404],
      ['ratelimited', 429],
    ];
    for (const [slackError, expectedStatus] of errorCases) {
      forcedError = slackError;
      await assert.rejects(
        connectors.callTool('slack', 'list_channels', {}),
        (error: unknown) => error instanceof HttpError && error.statusCode === expectedStatus,
        `Expected ${slackError} to map to HTTP ${expectedStatus}`,
      );
    }
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Slack OAuth HTTP routes protect initiation, handle callbacks, check, and disconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-routes-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });

  const server = await createServer(readConfig({
    HALO_DEMO: '1',
    HALO_DATA_DIR: directory,
    HALO_ORIGIN: origin,
    SLACK_CLIENT_ID: oauth.clientId,
    SLACK_CLIENT_SECRET: oauth.clientSecret,
  }));
  const requests = mockSlack(t);
  try {
    const initial = connectorView.parse((await server.inject({ url: '/api/connectors/slack' })).json());
    assert.equal(initial.configured, true);
    assert.equal(initial.supportsTokenAuth, false);
    assert.equal(initial.interactionMode, 'redirect');

    // CSRF & origin protection.
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/slack/authorize' })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/slack/authorize', headers: { ...headers, origin: 'https://evil.example' } })).statusCode, 403);

    const start = await server.inject({ method: 'POST', url: '/api/connectors/slack/authorize', headers });
    assert.equal(start.statusCode, 200);
    const parsed = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsed.kind, 'redirect');
    const state = new URL(parsed.url).searchParams.get('state');
    const cookie = start.cookies[0];
    assert.ok(cookie);

    // Missing cookie -> expired.
    const rejected = await server.inject({ url: `${slackCallbackPath}?code=fixture&state=${state}` });
    assert.equal(rejected.headers.location, '/settings?section=connectors&slack=expired');
    assert.equal(requests.length, 0);

    // Valid callback -> connected and clears cookie.
    const completed = await server.inject({
      url: `${slackCallbackPath}?code=fixture&state=${state}`,
      cookies: { [cookie.name]: cookie.value },
    });
    assert.equal(completed.statusCode, 303);
    assert.equal(completed.headers.location, '/settings?section=connectors&slack=connected');
    assert.match(String(completed.headers['set-cookie']), /Max-Age=0/);
    assert.doesNotMatch(completed.body + JSON.stringify(completed.headers), secrets);

    const connected = connectorView.parse((await server.inject({ url: '/api/connectors/slack' })).json());
    assert.equal(connected.connection.status, 'connected');
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/slack/check', headers })).statusCode, 200);

    // Denied callback preserves existing connection.
    const retry = await server.inject({ method: 'POST', url: '/api/connectors/slack/authorize', headers });
    const retryCookie = retry.cookies[0];
    assert.ok(retryCookie);
    const retryState = new URL(connectorAuthorizeResponse.parse(retry.json()).url).searchParams.get('state');
    const denied = await server.inject({
      url: `${slackCallbackPath}?error=access_denied&state=${retryState}`,
      cookies: { [retryCookie.name]: retryCookie.value },
    });
    assert.equal(denied.headers.location, '/settings?section=connectors&slack=denied');
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/slack' })).json()).connection.status, 'connected');

    // Disconnect via service and provider routes.
    const disconnected = connectorView.parse((await server.inject({ method: 'DELETE', url: '/api/connectors/slack', headers })).json());
    assert.equal(disconnected.connection.status, 'disconnected');

    const secure = new SlackOAuth(oauth);
    assert.match(secure.begin(1).cookie, /^__Host-halo_slack_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('slack__send_message enforces mandatory one-shot approval even under allow policy, blocks deny and scheduled runs, and cancels on disconnect', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-slack-write-gate-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });

  const postedMessages: { channel: string; text: string }[] = [];
  mockSlack(t, (url, options) => {
    if (url.pathname === '/api/chat.postMessage') {
      const body = z.object({ channel: z.string(), text: z.string() }).parse(JSON.parse(String(options?.body)));
      postedMessages.push(body);
      return Response.json({ ok: true, channel: body.channel, ts: `170000010${postedMessages.length}.000100` });
    }
    return undefined;
  });

  let requestedTool = 'slack__list_channels';
  let requestedArgs: Record<string, unknown> = {};
  const offeredToolsPerCall: string[][] = [];

  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = z.object({
      messages: z.object({ role: z.string() }).array(),
      tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
    }).parse(JSON.parse(text));
    offeredToolsPerCall.push((body.tools ?? []).map((item) => item.function.name));
    const finished = body.messages.some((item) => item.role === 'tool');
    const delta = finished
      ? { role: 'assistant', content: '操作已完成。' }
      : {
          role: 'assistant',
          tool_calls: [{ index: 0, id: `call-${requestedTool}`, type: 'function', function: { name: requestedTool, arguments: JSON.stringify(requestedArgs) } }],
        };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      'data: ' + JSON.stringify({
        id: 'slack-model',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: finished ? 'stop' : 'tool_calls' }],
      }) + '\n\ndata: [DONE]\n\n',
    );
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');

  const config = readConfig({
    HALO_DATA_DIR: directory,
    HALO_ORIGIN: origin,
    SLACK_CLIENT_ID: oauth.clientId,
    SLACK_CLIENT_SECRET: oauth.clientSecret,
  });
  const server = await createServer(config);
  await configureModel(server, {
    model: 'fixture',
    api: 'chat-completions',
    apiKey: 'fake-model-key',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
  });

  async function authorizeSlack() {
    const start = await server.inject({ method: 'POST', url: '/api/connectors/slack/authorize', headers });
    const parsed = connectorAuthorizeResponse.parse(start.json());
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const state = new URL(parsed.url).searchParams.get('state');
    const cb = await server.inject({ url: `${slackCallbackPath}?code=fixture&state=${state}`, cookies: { [cookie.name]: cookie.value } });
    assert.equal(cb.headers.location, '/settings?section=connectors&slack=connected');
  }

  async function submitManual(promptText: string) {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Slack 测试' } })).json());
    return run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${created.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: promptText },
    })).json());
  }

  async function waitFor(id: string, predicate: (view: RunView) => boolean) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Run failed unexpectedly');
      if (predicate(view)) return view;
      await setTimeout(50);
    }
    throw new Error('Slack task did not reach expected state');
  }

  try {
    await authorizeSlack();

    // 1. Set slack policy to 'allow': read tool runs directly, write tool STILL requires explicit approval!
    const perms = permissions.parse((await server.inject({
      method: 'PUT',
      url: '/api/permissions',
      headers,
      payload: { slack: 'allow' },
    })).json());
    assert.equal(perms.slack, 'allow');

    requestedTool = 'slack__list_channels';
    requestedArgs = {};
    const readRun = await submitManual('列出 Slack 频道');
    const readDone = await waitFor(readRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(readDone.accessRequests.length, 0);
    assert.ok(readDone.items.some((item) => item.kind === 'tool' && item.name === 'slack__list_channels' && item.state === 'done'));

    // Now invoke slack__send_message under 'allow' policy: MUST park for approval!
    requestedTool = 'slack__send_message';
    requestedArgs = { channelId: 'C100', text: 'Deploy completed' };
    const writeRun = await submitManual('在 C100 发送部署完成通知');
    const parked = await waitFor(writeRun.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal(parked.run.status, 'waiting_approval');
    assert.equal(postedMessages.length, 0);
    const writeReq = parked.accessRequests[0];
    assert.ok(writeReq);
    assert.equal(writeReq.tool, 'slack__send_message');
    assert.equal(writeReq.group, 'slack');

    // Approve once -> executes once and transitions to applied.
    assert.equal((await server.inject({
      method: 'POST',
      url: `/api/access-requests/${writeReq.id}/decision`,
      headers,
      payload: { decision: 'approved' },
    })).statusCode, 200);
    const writeDone = await waitFor(writeRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(postedMessages.length, 1);
    assert.deepEqual(postedMessages[0], { channel: 'C100', text: 'Deploy completed' });
    assert.equal(writeDone.accessRequests[0]?.status, 'applied');

    // Verify one-shot claim cannot be reused once applied.
    const inspectStore = new Store(join(directory, 'app.sqlite'));
    try {
      const storedReq = inspectStore.accessRequestsForRun(writeRun.id)[0];
      assert.equal(storedReq?.status, 'applied');
      const taskOp = inspectStore.operationsForRun(writeRun.id)[0];
      assert.ok(taskOp);
      const fullAccess = inspectStore.accessForTask(taskOp.taskId);
      assert.ok(fullAccess);
      assert.equal(inspectStore.claimAccess(taskOp.taskId, 'slack', fullAccess.digest), false);
    } finally {
      inspectStore.close();
    }

    // 2. Scheduled / trial run cannot use slack__send_message.
    offeredToolsPerCall.length = 0;
    requestedTool = 'slack__list_channels';
    requestedArgs = {};
    const createdSchedule = schedule.parse((await server.inject({
      method: 'POST',
      url: '/api/schedules',
      headers,
      payload: {
        title: 'Slack 定时检查',
        prompt: '检查 Slack 频道',
        time: '09:00',
        period: { kind: 'daily' },
        timezone: 'Asia/Singapore',
        enabled: false,
      },
    })).json());
    const trialRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/schedules/${createdSchedule.id}/runs`,
      headers,
      payload: { key: randomUUID() },
    })).json());
    await waitFor(trialRun.id, (view) => view.run.status === 'succeeded');
    assert.ok(offeredToolsPerCall.length > 0);
    for (const offered of offeredToolsPerCall) {
      assert.ok(!offered.includes('slack__send_message'), 'Scheduled/trial runs must not be offered slack__send_message');
    }

    // 3. Deny policy blocks slack__send_message without creating an approval request.
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { slack: 'deny' } });
    requestedTool = 'slack__send_message';
    requestedArgs = { channelId: 'C100', text: 'Should be blocked' };
    const deniedRun = await submitManual('发送被禁止的消息');
    const deniedDone = await waitFor(deniedRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(deniedDone.accessRequests.length, 0);
    assert.equal(postedMessages.length, 1);

    // 4. Disconnecting Slack while write approval is pending cancels it and never posts.
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { slack: 'allow' } });
    requestedTool = 'slack__send_message';
    requestedArgs = { channelId: 'C100', text: 'Should be cancelled' };
    const cancelRun = await submitManual('发送待断开的消息');
    await waitFor(cancelRun.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal((await server.inject({ method: 'DELETE', url: '/api/connectors/slack', headers })).statusCode, 200);
    const cancelledDone = await waitFor(cancelRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(cancelledDone.accessRequests[0]?.status, 'cancelled');
    assert.equal(postedMessages.length, 1);
  } finally {
    await server.close();
    model.closeAllConnections();
    model.close();
    await rm(directory, { recursive: true, force: true });
  }
});
