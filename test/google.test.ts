import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { readConfig } from '../apps/server/config.ts';
import { GmailConnector } from '../apps/server/connectors/google/gmail.ts';
import { GoogleCalendarConnector } from '../apps/server/connectors/google/google-calendar.ts';
import { GoogleConnector } from '../apps/server/connectors/google/google.ts';
import { googleCallbackPath, googleCredential, googleScopes } from '../apps/server/connectors/google/google-oauth.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { googleConnections, permissions, run, runView, thread } from '../packages/contracts/index.ts';
import type { GoogleService, RunView } from '../packages/contracts/index.ts';

const oauth = { clientId: 'fixture-client', clientSecret: 'fixture-client-secret', callbackUrl: `http://127.0.0.1:8788${googleCallbackPath}` };
const scopes = ['openid', 'email', ...googleScopes.gmail, ...googleScopes.calendar];
const token = { access_token: 'fixture-access-secret', refresh_token: 'fixture-refresh-secret', expires_in: 3600, token_type: 'Bearer', scope: scopes.join(' ') };
const identity = { sub: 'google-subject', email: 'owner@example.com', email_verified: true };
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };
const secrets = /fixture-access-secret|fixture-refresh-secret|fixture-client-secret/;
const message = { id: 'abc', threadId: 'thread1', snippet: 'Private mail', labelIds: ['INBOX'], payload: {
  mimeType: 'multipart/alternative', headers: [{ name: 'Subject', value: 'Private subject' }, { name: 'From', value: 'friend@example.com' }],
  parts: [{ mimeType: 'text/plain', body: { data: Buffer.from('Private body\n' + 'a'.repeat(8500)).toString('base64url') } },
    { mimeType: 'text/html', body: { data: Buffer.from('<p>Duplicate HTML</p>').toString('base64url') } },
    { mimeType: 'text/plain', filename: 'secret.txt', body: { data: Buffer.from('attachment-not-body').toString('base64url') } }],
} };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'halo-google-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const value = { directory, store, google: new GoogleConnector(store, directory, oauth) };
  t.after(async () => { value.store.close(); await rm(directory, { recursive: true, force: true }); });
  return value;
}

function provider(t: TestContext, respond?: (url: URL, options?: RequestInit) => Response | Promise<Response> | undefined) {
  const original = globalThis.fetch;
  const requests: { url: URL; options?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (!['oauth2.googleapis.com', 'openidconnect.googleapis.com', 'gmail.googleapis.com', 'www.googleapis.com'].includes(url.hostname)) return original(input, options);
    requests.push({ url, options });
    assert.equal(options?.redirect, 'error');
    const custom = respond?.(url, options);
    if (custom !== undefined) return custom;
    if (url.pathname === '/token') return Response.json(token);
    if (url.pathname === '/revoke') return new Response('');
    assert.match(new Headers(options?.headers).get('authorization') ?? '', /^Bearer fixture-/);
    if (url.pathname === '/v1/userinfo') return Response.json(identity);
    if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: identity.email });
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'abc', threadId: 'thread1' }], nextPageToken: 'mail-page-2' });
    if (url.pathname.endsWith('/messages/abc')) return Response.json(url.searchParams.get('format') === 'metadata'
      ? { id: message.id, labelIds: message.labelIds, payload: { headers: message.payload.headers } } : message);
    if (url.pathname.endsWith('/threads/thread1')) return Response.json({ id: 'thread1', messages: [{ id: 'abc' }] });
    if (url.pathname.endsWith('/calendarList')) return Response.json({ items: [{ id: 'primary', summary: 'My calendar', timeZone: 'Asia/Singapore' }], nextPageToken: 'cal-page-2' });
    if (url.pathname.endsWith('/events')) return Response.json({ timeZone: 'Asia/Singapore', items: [
      { id: 'all-day', summary: 'Holiday', start: { date: '2026-12-05' }, end: { date: '2026-12-06' } },
      { id: 'repeat-instance', recurringEventId: 'repeat', summary: 'Meeting', description: 'd'.repeat(4500),
        start: { dateTime: '2026-12-05T14:00:00+08:00' }, end: { dateTime: '2026-12-05T15:00:00+08:00' } },
    ] });
    throw new Error(`Unexpected Google path: ${url.pathname}`);
  });
  return requests;
}

async function connect(google: GoogleConnector, service: GoogleService) {
  const authorization = google.beginAuthorization(service);
  const state = new URL(authorization.url).searchParams.get('state');
  await google.completeAuthorization({ state, code: 'fixture-code' }, authorization.cookie);
  return authorization;
}

function expire(store: Store, directory: string) {
  const saved = store.getGoogleConnection();
  assert.ok(saved);
  const cipher = new ConnectorCredentials(directory);
  const credential = googleCredential.parse(JSON.parse(cipher.decrypt(saved.encryptedCredential)));
  store.saveGoogleConnection({ ...saved, encryptedCredential: cipher.encrypt(JSON.stringify({ ...credential, expiresAt: 0 })) });
}

test('Google config is optional, requires both secrets, and validates callback origins', () => {
  assert.equal(readConfig({ HALO_DEMO: '1' }).google, undefined);
  const env = { HALO_DEMO: '1', GOOGLE_CLIENT_ID: oauth.clientId, GOOGLE_CLIENT_SECRET: oauth.clientSecret };
  assert.deepEqual(readConfig(env).google, oauth);
  assert.equal(readConfig({ ...env, HALO_ORIGIN: 'https://halo.example.com' }).google?.callbackUrl, `https://halo.example.com${googleCallbackPath}`);
  assert.throws(() => readConfig({ ...env, GOOGLE_CLIENT_SECRET: '' }));
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://halo.example.com' }));
});

test('OAuth binds browser state and PKCE, encrypts credentials, and preserves each service across reopen', async (t) => {
  const value = await fixture(t);
  const requests = provider(t);
  const authorization = value.google.beginAuthorization('gmail');
  const url = new URL(authorization.url);
  const state = url.searchParams.get('state');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'select_account consent');
  assert.ok(url.searchParams.get('scope')?.includes(googleScopes.gmail[0] ?? 'missing'));
  assert.ok(!url.searchParams.get('scope')?.includes(googleScopes.calendar[0] ?? 'missing'));
  await assert.rejects(value.google.completeAuthorization({ state, code: 'code' }, 'halo_google_oauth=wrong'), /校验/);
  assert.equal(requests.length, 0);
  await value.google.completeAuthorization({ state, code: 'code' }, authorization.cookie);
  const exchange = requests.find((item) => item.url.pathname === '/token');
  const verifier = new URLSearchParams(String(exchange?.options?.body)).get('code_verifier');
  assert.ok(verifier);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(value.google.status().gmail.status, 'connected');
  assert.equal(value.google.status().calendar.status, 'disconnected');
  assert.doesNotMatch(JSON.stringify(value.store.getGoogleConnection()), secrets);
  assert.doesNotMatch(JSON.stringify(value.google.status()), secrets);
  assert.equal((await stat(join(value.directory, 'connector.key'))).mode & 0o777, 0o600);
  await assert.rejects(value.google.completeAuthorization({ state, code: 'code' }, authorization.cookie), /过期/);
  await connect(value.google, 'calendar');
  value.store.close();
  value.store = new Store(join(value.directory, 'app.sqlite'));
  value.google = new GoogleConnector(value.store, value.directory, oauth);
  assert.equal(value.google.status().gmail.status, 'connected');
  assert.equal(value.google.status().calendar.status, 'connected');
  assert.doesNotMatch((await readFile(join(value.directory, 'app.sqlite'))).toString(), secrets);
  const noConfig = new GoogleConnector(value.store, value.directory);
  assert.equal(noConfig.status().gmail.status, 'error');
  assert.throws(() => noConfig.beginAuthorization('gmail'), /尚未配置/);
});

test('cancelled, expired, partial and wrong-account grants preserve the working connection', async (t) => {
  const value = await fixture(t);
  let mode = 'normal';
  provider(t, (url) => {
    if (url.pathname === '/token' && mode === 'partial') return Response.json({ ...token, scope: googleScopes.gmail.join(' ') });
    if (url.pathname === '/v1/userinfo' && mode === 'wrong') return Response.json({ ...identity, sub: 'another-account' });
    return undefined;
  });
  await connect(value.google, 'gmail');
  const previous = value.store.getGoogleConnection();
  mode = 'partial';
  await assert.rejects(connect(value.google, 'calendar'), /未授予/);
  mode = 'wrong';
  await assert.rejects(connect(value.google, 'calendar'), /已连接的 Google 账号/);
  const cancelled = value.google.beginAuthorization('calendar');
  await assert.rejects(value.google.completeAuthorization({ state: new URL(cancelled.url).searchParams.get('state'), error: 'access_denied' }, cancelled.cookie), /已取消/);
  const expired = value.google.beginAuthorization('calendar');
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 11 * 60_000);
  await assert.rejects(value.google.completeAuthorization({ state: new URL(expired.url).searchParams.get('state'), code: 'code' }, expired.cookie), /过期/);
  clock.mock.restore();
  assert.deepEqual(value.store.getGoogleConnection(), previous);
});

test('after both Google services are disconnected, a new account must supply its own refresh token', async (t) => {
  const value = await fixture(t);
  const nextAccount = { ...identity, sub: 'another-account', email: 'other@example.com' };
  let switchAccount = false;
  let omitRefresh = false;
  provider(t, (url) => {
    if (url.pathname === '/v1/userinfo' && switchAccount) return Response.json(nextAccount);
    if (url.pathname === '/token' && omitRefresh) return Response.json({ ...token, refresh_token: undefined });
    return undefined;
  });
  await connect(value.google, 'gmail');
  await connect(value.google, 'calendar');
  value.google.disable('gmail');
  assert.equal(value.google.status().calendar.status, 'connected');
  switchAccount = true;
  await assert.rejects(connect(value.google, 'gmail'), /已连接的 Google 账号/);
  value.google.disable('calendar');
  const disconnected = value.store.getGoogleConnection();
  omitRefresh = true;
  await assert.rejects(connect(value.google, 'calendar'), /离线访问/);
  assert.deepEqual(value.store.getGoogleConnection(), disconnected);
  omitRefresh = false;
  const authorization = await connect(value.google, 'calendar');
  assert.equal(new URL(authorization.url).searchParams.has('login_hint'), false);
  assert.equal(value.store.getGoogleConnection()?.subject, nextAccount.sub);
  assert.equal(value.google.status().gmail.status, 'disconnected');
  assert.equal(value.google.status().calendar.status, 'connected');
});

test('refresh is shared, retains a missing refresh token, and does not invalidate approvals', async (t) => {
  const value = await fixture(t);
  let omitRefresh = false;
  const requests = provider(t, (url) => {
    if (url.pathname === '/token' && omitRefresh) return Response.json({ ...token, refresh_token: undefined });
    return undefined;
  });
  await connect(value.google, 'gmail');
  omitRefresh = true;
  await connect(value.google, 'calendar');
  const revision = value.google.revision('gmail');
  expire(value.store, value.directory);
  const before = requests.filter((item) => item.url.pathname === '/token').length;
  await Promise.all([value.google.check('gmail'), value.google.check('calendar')]);
  assert.equal(requests.filter((item) => item.url.pathname === '/token').length, before + 1);
  assert.equal(value.google.revision('gmail'), revision);
  const credential = googleCredential.parse(JSON.parse(new ConnectorCredentials(value.directory).decrypt(value.store.getGoogleConnection()?.encryptedCredential ?? '')));
  assert.equal(credential.refreshToken, token.refresh_token);
});

test('cancelling a popup preserves connected services and cannot cancel a newer authorization', async (t) => {
  const value = await fixture(t);
  provider(t);
  await connect(value.google, 'gmail');
  const previous = value.store.getGoogleConnection();
  const cancelled = value.google.beginAuthorization('calendar');
  value.google.cancelAuthorization(cancelled.state);
  await assert.rejects(value.google.completeAuthorization({ state: cancelled.state, code: 'code' }, cancelled.cookie), /过期/);
  assert.deepEqual(value.store.getGoogleConnection(), previous);
  const latest = value.google.beginAuthorization('calendar');
  value.google.cancelAuthorization(cancelled.state);
  await value.google.completeAuthorization({ state: latest.state, code: 'code' }, latest.cookie);
  assert.equal(value.google.status().calendar.status, 'connected');
  assert.equal(value.google.status().gmail.status, 'connected');
});

test('cancelling while Google exchanges a code prevents a late connection', async (t) => {
  const value = await fixture(t);
  let release = (_response: Response) => {};
  let started = () => {};
  const entered = new Promise<void>((resolve) => { started = resolve; });
  provider(t, (url) => url.pathname === '/token' ? new Promise<Response>((resolve) => { release = resolve; started(); }) : undefined);
  const authorization = value.google.beginAuthorization('gmail');
  const completing = value.google.completeAuthorization({ state: authorization.state, code: 'code' }, authorization.cookie);
  await entered;
  value.google.cancelAuthorization(authorization.state);
  release(Response.json(token));
  await assert.rejects(completing, /取代/);
  assert.equal(value.google.status().authorized, false);
});

test('Gmail reads metadata, threads, MIME bodies and offsets; Calendar preserves all-day dates and expands repeats', async (t) => {
  const value = await fixture(t);
  let html = false;
  const requests = provider(t, (url) => url.pathname.endsWith('/messages/abc') && html ? Response.json({ ...message, payload: {
    mimeType: 'text/html', body: { data: Buffer.from('<style>hidden</style><p>Hello &amp; &#x4e16;&#30028;</p><script>evil()</script>').toString('base64url') },
  } }) : undefined);
  await connect(value.google, 'gmail');
  await connect(value.google, 'calendar');
  const gmail = new GmailConnector(value.google);
  const calendar = new GoogleCalendarConnector(value.google);
  const found = await gmail.read({ resource: 'search', query: 'is:unread', pageToken: 'page-1' });
  assert.match(JSON.stringify(found), /Private subject|mail-page-2/);
  assert.ok(requests.some((item) => item.url.searchParams.get('pageToken') === 'page-1'));
  const first = await gmail.read({ resource: 'message', id: 'abc' });
  assert.match(JSON.stringify(first), /"nextOffset":8000/);
  assert.doesNotMatch(JSON.stringify(first), /Duplicate HTML|attachment-not-body/);
  assert.match(JSON.stringify(await gmail.read({ resource: 'message', id: 'abc', offset: 8000 })), /"nextOffset":null/);
  assert.match(JSON.stringify(await gmail.read({ resource: 'thread', id: 'thread1' })), /"messageIds":\["abc"\]/);
  html = true;
  const body = await gmail.read({ resource: 'message', id: 'abc' });
  assert.match(JSON.stringify(body), /Hello & 世界/);
  assert.doesNotMatch(JSON.stringify(body), /evil|hidden/);
  assert.match(JSON.stringify(await calendar.read({ resource: 'calendars' })), /cal-page-2/);
  const events = await calendar.read({ resource: 'events', calendarId: 'owner@example.com', timeMin: '2026-12-05T00:00:00+08:00', timeMax: '2026-12-06T00:00:00+08:00', timezone: 'Asia/Singapore' });
  assert.match(JSON.stringify(events), /"date":"2026-12-06"/);
  assert.match(JSON.stringify(events), /"descriptionTruncated":true/);
  const request = requests.find((item) => item.url.pathname.endsWith('/events'));
  assert.equal(request?.url.searchParams.get('singleEvents'), 'true');
  assert.equal(request?.url.searchParams.get('orderBy'), 'startTime');
  assert.equal(request?.url.searchParams.get('timeZone'), 'Asia/Singapore');
  const count = requests.length;
  await assert.rejects(calendar.read({ resource: 'events', calendarId: 'primary', timeMin: '2026-12-06T00:00:00Z', timeMax: '2026-12-05T00:00:00Z', timezone: 'Asia/Singapore' }));
  await assert.rejects(gmail.read({ resource: 'message', id: '../profile' }));
  assert.equal(requests.length, count);
});

test('disabling wins over pending callbacks and reads; revoke failure leaves both services disabled and retryable', async (t) => {
  const value = await fixture(t);
  let hold = false;
  let revokeFails = false;
  let release: (response: Response) => void = () => { throw new Error('No request pending'); };
  let started = () => {};
  provider(t, (url) => {
    if (url.pathname.endsWith('/profile') && hold) return new Promise<Response>((resolve) => { release = resolve; started(); });
    if (url.pathname === '/revoke' && revokeFails) return Response.json({ error: 'server_error' }, { status: 503 });
    return undefined;
  });
  await connect(value.google, 'gmail');
  await connect(value.google, 'calendar');
  const pending = value.google.beginAuthorization('gmail');
  value.google.disable('gmail');
  await assert.rejects(value.google.completeAuthorization({ state: new URL(pending.url).searchParams.get('state'), code: 'code' }, pending.cookie), /取代/);
  await connect(value.google, 'gmail');
  hold = true;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const reading = value.google.check('gmail');
  await entered;
  value.google.disable('gmail');
  release(Response.json({ emailAddress: identity.email }));
  await assert.rejects(reading, /连接已更改/);
  assert.equal(value.google.status().calendar.status, 'connected');
  revokeFails = true;
  await assert.rejects(value.google.disconnect(), /服务已停用/);
  assert.equal(value.google.status().gmail.status, 'disconnected');
  assert.equal(value.google.status().calendar.status, 'disconnected');
  assert.equal(value.google.status().authorized, true);
  revokeFails = false;
  await value.google.disconnect();
  assert.equal(value.google.status().authorized, false);
});

test('old databases acquire safe permission defaults without losing prior policies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-google-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE permissions (id INTEGER PRIMARY KEY, web TEXT NOT NULL, github TEXT NOT NULL, notes TEXT NOT NULL) STRICT; INSERT INTO permissions VALUES (1, 'deny', 'allow', 'ask')");
  old.close();
  const store = new Store(path);
  try {
    assert.deepEqual(store.getPermissions(), { web: 'deny', github: 'allow', gmail: 'ask', calendar: 'ask' });
    store.setPermissions({ gmail: 'deny', calendar: 'allow' });
    store.setPermissions({ web: 'allow', github: 'ask' });
    assert.equal(store.getPermissions().gmail, 'deny');
    assert.equal(store.getPermissions().calendar, 'allow');
  } finally { store.close(); }
});

test('missing offline credentials, revoked refresh tokens and malformed API data fail without leaking secrets', async (t) => {
  const value = await fixture(t);
  let mode = 'missing';
  provider(t, (url) => {
    if (url.pathname === '/token' && mode === 'missing') return Response.json({ ...token, refresh_token: undefined });
    if (url.pathname === '/token' && mode === 'expired') return Response.json({ error: 'invalid_grant', error_description: token.refresh_token }, { status: 400 });
    if (url.pathname.endsWith('/profile') && mode === 'malformed') return Response.json({ secret: token.access_token });
    if (url.pathname === '/revoke') return Response.json({ error: 'invalid_token' }, { status: 400 });
    return undefined;
  });
  await assert.rejects(connect(value.google, 'gmail'), /离线访问/);
  assert.equal(value.google.status().authorized, false);
  mode = 'normal';
  await connect(value.google, 'gmail');
  expire(value.store, value.directory);
  mode = 'expired';
  await assert.rejects(value.google.check('gmail'), /授权已失效/);
  assert.equal(value.google.status().gmail.status, 'error');
  assert.doesNotMatch(JSON.stringify(value.google.status()), secrets);
  mode = 'normal';
  await connect(value.google, 'gmail');
  mode = 'malformed';
  await assert.rejects(value.google.check('gmail'), /无法识别的数据/);
  assert.doesNotMatch(JSON.stringify(value.google.status()), secrets);
  await value.google.disconnect();
  assert.equal(value.google.status().authorized, false);
});

test('Google API and agent enforce approvals across restart, hide secrets and cancel access on disable', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-google-agent-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const requests = provider(t);
  let tool = 'gmail_read';
  const modelInputs: string[] = [];
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    modelInputs.push(text);
    const body = z.object({ messages: z.object({ role: z.string() }).array() }).parse(JSON.parse(text));
    const finished = body.messages.some((item) => item.role === 'tool');
    const args = tool === 'gmail_read'
      ? { resource: 'search', query: 'is:unread', id: '', pageToken: '', offset: 0 }
      : { resource: 'calendars', calendarId: '', timeMin: '', timeMax: '', timezone: '', pageToken: '' };
    const delta = finished ? { role: 'assistant', content: '已完成读取。' } : { role: 'assistant',
      tool_calls: [{ index: 0, id: 'google-call', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'google-model', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: finished ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({ HALO_DATA_DIR: directory, GOOGLE_CLIENT_ID: oauth.clientId, GOOGLE_CLIENT_SECRET: oauth.clientSecret });
  let server = await createServer(config);
  await configureModel(server, { model: 'fixture', api: 'chat-completions', apiKey: 'fake-model-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  async function authorize(service: GoogleService) {
    const start = await server.inject({ method: 'POST', url: '/api/connectors/google/oauth', headers, payload: { service } });
    assert.equal(start.statusCode, 200, start.body);
    const url = new URL(z.object({ url: z.string() }).parse(start.json()).url);
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const callback = await server.inject({ url: `${googleCallbackPath}?state=${url.searchParams.get('state')}&code=code`, cookies: { [cookie.name]: cookie.value } });
    const completed = new URL(String(callback.headers.location), 'http://127.0.0.1:8788');
    const result = new URLSearchParams(completed.hash.slice(1));
    assert.equal(result.get('googleOAuth'), url.searchParams.get('state'));
    assert.equal(result.get('result'), 'connected');
    assert.equal(completed.searchParams.has('state'), false);
  }
  async function submit() {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Read Google data' } })).json());
    return run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers,
      payload: { key: randomUUID(), prompt: '读取 Google 数据' } })).json());
  }
  async function waitFor(id: string, predicate: (value: RunView) => boolean) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Task failed');
      if (predicate(view)) return view;
      await setTimeout(50);
    }
    throw new Error('Google task did not reach expected state');
  }
  try {
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/google/oauth', payload: { service: 'gmail' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/google/oauth', headers: { ...headers, origin: 'https://evil.example' }, payload: { service: 'gmail' } })).statusCode, 403);
    const cancelledAuthorization = await server.inject({ method: 'POST', url: '/api/connectors/google/oauth', headers, payload: { service: 'gmail' } });
    const cancelledState = z.object({ state: z.string() }).parse(cancelledAuthorization.json()).state;
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/google/oauth/cancel', payload: { state: cancelledState } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/google/oauth/cancel', headers, payload: { state: cancelledState } })).statusCode, 200);
    const cookie = cancelledAuthorization.cookies[0];
    assert.ok(cookie);
    const expired = await server.inject({ url: `${googleCallbackPath}?state=${cancelledState}&code=code`, cookies: { [cookie.name]: cookie.value } });
    assert.equal(new URLSearchParams(new URL(String(expired.headers.location), 'http://127.0.0.1:8788').hash.slice(1)).get('result'), 'expired');
    await authorize('gmail');
    await authorize('calendar');
    assert.equal(googleConnections.parse((await server.inject({ url: '/api/connectors/google' })).json()).gmail.status, 'connected');
    const item = await submit();
    const parked = await waitFor(item.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal(requests.filter((request) => request.url.pathname.endsWith('/messages')).length, 0);
    const access = parked.accessRequests[0];
    assert.ok(access);
    await server.close();
    const store = new Store(join(directory, 'app.sqlite'));
    expire(store, directory);
    store.close();
    server = await createServer(config);
    assert.equal((await server.inject({ method: 'POST', url: `/api/access-requests/${access.id}/decision`, headers, payload: { decision: 'approved' } })).statusCode, 200);
    const done = await waitFor(item.id, (view) => view.run.status === 'succeeded');
    assert.equal(done.accessRequests[0]?.status, 'applied');
    assert.ok(done.items.some((entry) => entry.kind === 'tool' && entry.name === 'gmail_read' && entry.state === 'done'));
    assert.match(modelInputs.at(-1) ?? '', /Private subject/);
    assert.doesNotMatch(modelInputs.join('\n'), secrets);
    tool = 'google_calendar_read';
    const cancelled = await submit();
    await waitFor(cancelled.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal((await server.inject({ method: 'DELETE', url: '/api/connectors/google/calendar', headers })).statusCode, 200);
    const stopped = await waitFor(cancelled.id, (view) => view.run.status === 'succeeded');
    assert.equal(stopped.accessRequests[0]?.status, 'cancelled');
    assert.ok(stopped.items.some((entry) => entry.kind === 'tool' && entry.state === 'error'));
    assert.equal(requests.filter((request) => request.url.pathname.endsWith('/calendarList')).length, 0);
    tool = 'gmail_read';
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { gmail: 'deny' } });
    const denied = await submit();
    const rejected = await waitFor(denied.id, (view) => view.run.status === 'succeeded');
    assert.equal(rejected.accessRequests.length, 0);
    assert.equal(permissions.parse((await server.inject({ url: '/api/permissions' })).json()).gmail, 'deny');
    const exported = await server.inject({ url: '/api/data/export', headers });
    assert.equal(exported.statusCode, 200);
    assert.doesNotMatch(exported.body, /encryptedCredential|encryptedToken|refreshToken|fixture-access-secret|fixture-refresh-secret|fixture-client-secret/);
    const reset = await server.inject({ method: 'POST', url: '/api/data/reset', headers, payload: { confirmation: '重置 Halo' } });
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal(googleConnections.parse((await server.inject({ url: '/api/connectors/google' })).json()).authorized, false);
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
  } finally { await server.close(); model.closeAllConnections(); model.close(); await rm(directory, { recursive: true, force: true }); }
});
