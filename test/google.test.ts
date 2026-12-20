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
import { readConfig } from '../apps/server/config.ts';
import { googleCallbackPath, googleCredential, googleScopes } from '../apps/server/connectors/auth/google-oauth.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { createServer } from '../apps/server/http.ts';
import { MailDrafts } from '../apps/server/storage/mail-drafts.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView, permissions, run, runView, thread } from '../packages/contracts/index.ts';
import type { ConnectorAuthorizeRequest, GoogleService, RunView } from '../packages/contracts/index.ts';
import { mailContent, mailDraft, mailDraftList } from '../packages/contracts/mail.ts';

const origin = 'http://127.0.0.1:8788';
const oauth = { clientId: 'fixture-client', clientSecret: 'fixture-client-secret', callbackUrl: `${origin}${googleCallbackPath}` };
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
  const value = { directory, store, connectors: new ConnectorManager(store, directory, { google: oauth, origin, mailEnabled: true }) };
  t.after(async () => { await value.connectors.close(); value.store.close(); await rm(directory, { recursive: true, force: true }); });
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

async function connect(connectors: ConnectorManager, service: GoogleService) {
  const authorization = connectors.beginAuthorize(service, origin, { service, granular: false });
  const state = new URL(authorization.url).searchParams.get('state');
  await connectors.completeGoogleAuthorization({ state, code: 'fixture-code' }, authorization.cookie);
  return authorization;
}

function expire(store: Store, directory: string) {
  const saved = store.connectors.getAccount('google');
  assert.ok(saved);
  const cipher = new ConnectorCredentials(directory);
  const credential = googleCredential.parse(JSON.parse(cipher.decrypt(saved.encryptedCredential)));
  store.connectors.saveAccount({ ...saved, encryptedCredential: cipher.encrypt(JSON.stringify({ ...credential, expiresAt: 0 })) });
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
  const authorization = value.connectors.beginAuthorize('gmail', origin, { service: 'gmail', granular: false });
  assert.equal(authorization.kind, 'popup');
  const url = new URL(authorization.url);
  const state = url.searchParams.get('state');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'select_account consent');
  assert.ok(url.searchParams.get('scope')?.includes(googleScopes.gmail[0] ?? 'missing'));
  assert.ok(!url.searchParams.get('scope')?.includes(googleScopes.calendar[0] ?? 'missing'));
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state, code: 'code' }, 'halo_google_oauth=wrong'), /校验/);
  assert.equal(requests.length, 0);
  await value.connectors.completeGoogleAuthorization({ state, code: 'code' }, authorization.cookie);
  const exchange = requests.find((item) => item.url.pathname === '/token');
  const verifier = new URLSearchParams(String(exchange?.options?.body)).get('code_verifier');
  assert.ok(verifier);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(value.connectors.view('gmail').connection.status, 'connected');
  assert.equal(value.connectors.view('calendar').connection.status, 'disconnected');
  assert.doesNotMatch(JSON.stringify(value.store.connectors.getAccount('google')), secrets);
  assert.doesNotMatch(JSON.stringify(value.connectors.listViews()), secrets);
  assert.equal((await stat(join(value.directory, 'connector.key'))).mode & 0o777, 0o600);
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state, code: 'code' }, authorization.cookie), /过期/);
  await connect(value.connectors, 'calendar');
  await value.connectors.close();
  value.store.close();
  value.store = new Store(join(value.directory, 'app.sqlite'));
  value.connectors = new ConnectorManager(value.store, value.directory, { google: oauth, origin, mailEnabled: true });
  assert.equal(value.connectors.view('gmail').connection.status, 'connected');
  assert.equal(value.connectors.view('calendar').connection.status, 'connected');
  assert.doesNotMatch((await readFile(join(value.directory, 'app.sqlite'))).toString(), secrets);
  const noConfig = new ConnectorManager(value.store, value.directory, { origin });
  assert.equal(noConfig.view('gmail').connection.status, 'error');
  assert.throws(() => noConfig.beginAuthorize('gmail', origin), /尚未配置/);
  await noConfig.close();
});

test('cancelled, expired, partial and wrong-account grants preserve the working connection', async (t) => {
  const value = await fixture(t);
  let mode = 'normal';
  provider(t, (url) => {
    if (url.pathname === '/token' && mode === 'partial') return Response.json({ ...token, scope: googleScopes.gmail.join(' ') });
    if (url.pathname === '/v1/userinfo' && mode === 'wrong') return Response.json({ ...identity, sub: 'another-account' });
    return undefined;
  });
  await connect(value.connectors, 'gmail');
  const previousAccount = value.store.connectors.getAccount('google');
  const previousServices = value.store.connectors.listServices('google');
  mode = 'partial';
  await assert.rejects(connect(value.connectors, 'calendar'), /未授予/);
  mode = 'wrong';
  await assert.rejects(connect(value.connectors, 'calendar'), /已连接的 Google 账号/);
  const cancelled = value.connectors.beginAuthorize('calendar', origin);
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state: new URL(cancelled.url).searchParams.get('state'), error: 'access_denied' }, cancelled.cookie), /已取消/);
  const expired = value.connectors.beginAuthorize('calendar', origin);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 11 * 60_000);
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state: new URL(expired.url).searchParams.get('state'), code: 'code' }, expired.cookie), /过期/);
  clock.mock.restore();
  assert.deepEqual(value.store.connectors.getAccount('google'), previousAccount);
  assert.deepEqual(value.store.connectors.listServices('google'), previousServices);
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
  await connect(value.connectors, 'gmail');
  await connect(value.connectors, 'calendar');
  value.connectors.disconnectService('gmail');
  assert.equal(value.connectors.view('calendar').connection.status, 'connected');
  switchAccount = true;
  await assert.rejects(connect(value.connectors, 'gmail'), /已连接的 Google 账号/);
  value.connectors.disconnectService('calendar');
  const disconnectedAccount = value.store.connectors.getAccount('google');
  omitRefresh = true;
  await assert.rejects(connect(value.connectors, 'calendar'), /离线访问/);
  assert.deepEqual(value.store.connectors.getAccount('google'), disconnectedAccount);
  omitRefresh = false;
  const authorization = await connect(value.connectors, 'calendar');
  assert.equal(new URL(authorization.url).searchParams.has('login_hint'), false);
  assert.equal(value.store.connectors.getAccount('google')?.subject, nextAccount.sub);
  assert.equal(value.connectors.view('gmail').connection.status, 'disconnected');
  assert.equal(value.connectors.view('calendar').connection.status, 'connected');
});

test('refresh is shared, retains a missing refresh token, and does not invalidate approvals', async (t) => {
  const value = await fixture(t);
  let omitRefresh = false;
  const requests = provider(t, (url) => {
    if (url.pathname === '/token' && omitRefresh) return Response.json({ ...token, refresh_token: undefined });
    return undefined;
  });
  await connect(value.connectors, 'gmail');
  omitRefresh = true;
  await connect(value.connectors, 'calendar');
  const revision = value.connectors.serviceRevision('gmail');
  expire(value.store, value.directory);
  const before = requests.filter((item) => item.url.pathname === '/token').length;
  await Promise.all([value.connectors.check('gmail'), value.connectors.check('calendar')]);
  assert.equal(requests.filter((item) => item.url.pathname === '/token').length, before + 1);
  assert.equal(value.connectors.serviceRevision('gmail'), revision);
  const credential = googleCredential.parse(JSON.parse(new ConnectorCredentials(value.directory).decrypt(value.store.connectors.getAccount('google')?.encryptedCredential ?? '')));
  assert.equal(credential.refreshToken, token.refresh_token);
});

test('cancelling a popup preserves connected services and cannot cancel a newer authorization', async (t) => {
  const value = await fixture(t);
  provider(t);
  await connect(value.connectors, 'gmail');
  const previousAccount = value.store.connectors.getAccount('google');
  const previousServices = value.store.connectors.listServices('google');
  const cancelled = value.connectors.beginAuthorize('calendar', origin);
  assert.equal(cancelled.kind, 'popup');
  value.connectors.cancelAuthorization('calendar', cancelled.state);
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state: cancelled.state, code: 'code' }, cancelled.cookie), /过期/);
  assert.deepEqual(value.store.connectors.getAccount('google'), previousAccount);
  assert.deepEqual(value.store.connectors.listServices('google'), previousServices);
  const latest = value.connectors.beginAuthorize('calendar', origin);
  assert.equal(latest.kind, 'popup');
  value.connectors.cancelAuthorization('calendar', cancelled.state);
  await value.connectors.completeGoogleAuthorization({ state: latest.state, code: 'code' }, latest.cookie);
  assert.equal(value.connectors.view('calendar').connection.status, 'connected');
  assert.equal(value.connectors.view('gmail').connection.status, 'connected');
});

test('cancelling while Google exchanges a code prevents a late connection', async (t) => {
  const value = await fixture(t);
  let release = (_response: Response) => {};
  let started = () => {};
  const entered = new Promise<void>((resolve) => { started = resolve; });
  provider(t, (url) => url.pathname === '/token' ? new Promise<Response>((resolve) => { release = resolve; started(); }) : undefined);
  const authorization = value.connectors.beginAuthorize('gmail', origin, { service: 'gmail', granular: false });
  assert.equal(authorization.kind, 'popup');
  const completing = value.connectors.completeGoogleAuthorization({ state: authorization.state, code: 'code' }, authorization.cookie);
  await entered;
  value.connectors.cancelAuthorization('gmail', authorization.state);
  release(Response.json(token));
  await assert.rejects(completing, /取代/);
  assert.equal(value.store.connectors.getAccount('google'), undefined);
});

test('Gmail MCP server reads metadata, threads, MIME bodies and offsets; Calendar preserves all-day dates and expands repeats', async (t) => {
  const value = await fixture(t);
  let html = false;
  const requests = provider(t, (url) => url.pathname.endsWith('/messages/abc') && html ? Response.json({ ...message, payload: {
    mimeType: 'text/html', body: { data: Buffer.from('<style>hidden</style><p>Hello &amp; &#x4e16;&#30028;</p><script>evil()</script>').toString('base64url') },
  } }) : undefined);
  await connect(value.connectors, 'gmail');
  await connect(value.connectors, 'calendar');
  const found = await value.connectors.callTool('gmail', 'search_messages', { query: 'is:unread', pageToken: 'page-1' });
  assert.match(found, /Private subject|mail-page-2/);
  assert.ok(requests.some((item) => item.url.searchParams.get('pageToken') === 'page-1'));
  const first = await value.connectors.callTool('gmail', 'get_message', { id: 'abc' });
  assert.match(first, /"nextOffset":8000/);
  assert.doesNotMatch(first, /Duplicate HTML|attachment-not-body/);
  assert.match(await value.connectors.callTool('gmail', 'get_message', { id: 'abc', offset: 8000 }), /"nextOffset":null/);
  assert.match(await value.connectors.callTool('gmail', 'get_thread', { id: 'thread1' }), /"messageIds":\["abc"\]/);
  html = true;
  const body = await value.connectors.callTool('gmail', 'get_message', { id: 'abc' });
  assert.match(body, /Hello & 世界/);
  assert.doesNotMatch(body, /evil|hidden/);
  assert.match(await value.connectors.callTool('calendar', 'list_calendars', {}), /cal-page-2/);
  const events = await value.connectors.callTool('calendar', 'list_events', {
    calendarId: 'owner@example.com',
    timeMin: '2026-12-05T00:00:00+08:00',
    timeMax: '2026-12-06T00:00:00+08:00',
    timezone: 'Asia/Singapore',
  });
  assert.match(events, /"date":"2026-12-06"/);
  assert.match(events, /"descriptionTruncated":true/);
  const request = requests.find((item) => item.url.pathname.endsWith('/events'));
  assert.equal(request?.url.searchParams.get('singleEvents'), 'true');
  assert.equal(request?.url.searchParams.get('orderBy'), 'startTime');
  assert.equal(request?.url.searchParams.get('timeZone'), 'Asia/Singapore');
  const count = requests.length;
  await assert.rejects(value.connectors.callTool('calendar', 'list_events', {
    calendarId: 'primary', timeMin: '2026-12-06T00:00:00Z', timeMax: '2026-12-05T00:00:00Z', timezone: 'Asia/Singapore',
  }));
  await assert.rejects(value.connectors.callTool('gmail', 'get_message', { id: '../profile' }));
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
  await connect(value.connectors, 'gmail');
  await connect(value.connectors, 'calendar');
  const pending = value.connectors.beginAuthorize('gmail', origin, { service: 'gmail', granular: false });
  value.connectors.disconnectService('gmail');
  await assert.rejects(value.connectors.completeGoogleAuthorization({ state: new URL(pending.url).searchParams.get('state'), code: 'code' }, pending.cookie), /取代/);
  await connect(value.connectors, 'gmail');
  hold = true;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const reading = value.connectors.check('gmail');
  await entered;
  value.connectors.disconnectService('gmail');
  release(Response.json({ emailAddress: identity.email }));
  await assert.rejects(reading, /连接已更改/);
  assert.equal(value.connectors.view('calendar').connection.status, 'connected');
  revokeFails = true;
  await assert.rejects(value.connectors.disconnectProvider('google'), /服务已停用/);
  assert.equal(value.connectors.view('gmail').connection.status, 'disconnected');
  assert.equal(value.connectors.view('calendar').connection.status, 'disconnected');
  assert.ok(value.store.connectors.getAccount('google'));
  revokeFails = false;
  await value.connectors.disconnectProvider('google');
  assert.equal(value.store.connectors.getAccount('google'), undefined);
});

test('old databases upgrade cleanly to v5 unified connector tables and safe permission defaults', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-google-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE permissions (id INTEGER PRIMARY KEY, web TEXT NOT NULL, github TEXT NOT NULL, notes TEXT NOT NULL) STRICT; INSERT INTO permissions VALUES (1, 'deny', 'allow', 'ask')");
  old.close();
  const store = new Store(path);
  try {
    assert.deepEqual(store.getPermissions(), { web: 'deny', github: 'ask', gmail: 'ask', calendar: 'ask', drive: 'ask', docs: 'ask', sheets: 'ask', figma: 'ask', slack: 'ask', feishu: 'ask' });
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
  await assert.rejects(connect(value.connectors, 'gmail'), /离线访问/);
  assert.equal(value.store.connectors.getAccount('google'), undefined);
  mode = 'normal';
  await connect(value.connectors, 'gmail');
  expire(value.store, value.directory);
  mode = 'expired';
  await assert.rejects(value.connectors.check('gmail'), /授权已失效/);
  assert.equal(value.connectors.view('gmail').connection.status, 'error');
  assert.doesNotMatch(JSON.stringify(value.connectors.view('gmail')), secrets);
  mode = 'normal';
  await connect(value.connectors, 'gmail');
  mode = 'malformed';
  await assert.rejects(value.connectors.check('gmail'), /无法识别的数据/);
  assert.doesNotMatch(JSON.stringify(value.connectors.view('gmail')), secrets);
  await value.connectors.disconnectProvider('google');
  assert.equal(value.store.connectors.getAccount('google'), undefined);
});

test('Google MCP API and agent enforce approvals across restart, hide secrets and cancel access on disable', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-google-agent-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const requests = provider(t);
  let tool = 'gmail__search_messages';
  const modelInputs: string[] = [];
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    modelInputs.push(text);
    const body = z.object({ messages: z.object({ role: z.string() }).array() }).parse(JSON.parse(text));
    const finished = body.messages.some((item) => item.role === 'tool');
    const args = tool === 'gmail__search_messages' ? { query: 'is:unread' } : {};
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
  async function authorize(service: 'gmail' | 'calendar') {
    const start = await server.inject({ method: 'POST', url: `/api/connectors/${service}/authorize`, headers, payload: { service, granular: false } });
    assert.equal(start.statusCode, 200, start.body);
    const parsed = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsed.kind, 'popup');
    const url = new URL(parsed.url);
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const callback = await server.inject({ url: `${googleCallbackPath}?state=${url.searchParams.get('state')}&code=code`, cookies: { [cookie.name]: cookie.value } });
    const completed = new URL(String(callback.headers.location), origin);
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
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize', payload: {} })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize', headers: { ...headers, origin: 'https://evil.example' }, payload: {} })).statusCode, 403);
    const cancelledAuthorization = await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize', headers, payload: { granular: false } });
    const cancelledParsed = connectorAuthorizeResponse.parse(cancelledAuthorization.json());
    assert.equal(cancelledParsed.kind, 'popup');
    const cancelledState = cancelledParsed.state;
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize/cancel', payload: { state: cancelledState } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize/cancel', headers, payload: { state: cancelledState } })).statusCode, 200);
    const cookie = cancelledAuthorization.cookies[0];
    assert.ok(cookie);
    const expired = await server.inject({ url: `${googleCallbackPath}?state=${cancelledState}&code=code`, cookies: { [cookie.name]: cookie.value } });
    assert.equal(new URLSearchParams(new URL(String(expired.headers.location), origin).hash.slice(1)).get('result'), 'expired');
    await authorize('gmail');
    await authorize('calendar');
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/gmail' })).json()).connection.status, 'connected');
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
    assert.ok(done.items.some((entry) => entry.kind === 'tool' && entry.name === 'gmail__search_messages' && entry.state === 'done'));
    assert.match(modelInputs.at(-1) ?? '', /Private subject/);
    assert.doesNotMatch(modelInputs.join('\n'), secrets);
    tool = 'calendar__list_calendars';
    const cancelled = await submit();
    await waitFor(cancelled.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal((await server.inject({ method: 'DELETE', url: '/api/connectors/calendar', headers })).statusCode, 200);
    const stopped = await waitFor(cancelled.id, (view) => view.run.status === 'succeeded');
    assert.equal(stopped.accessRequests[0]?.status, 'cancelled');
    assert.ok(stopped.items.some((entry) => entry.kind === 'tool' && entry.state === 'error'));
    assert.equal(requests.filter((request) => request.url.pathname.endsWith('/calendarList')).length, 0);
    tool = 'gmail__search_messages';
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
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/gmail' })).json()).connection.status, 'disconnected');
    assert.equal((await server.inject({ url: '/health' })).statusCode, 200);
  } finally { await server.close(); model.closeAllConnections(); model.close(); await rm(directory, { recursive: true, force: true }); }
});

test('email sends only the approved version, persists receipts, and never repeats uncertain sends', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-mail-agent-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });

  const address = 'http://127.0.0.1:8788';
  const reviewer = { ...headers, origin: address };
  const content = { to: ['person@example.com'], subject: '确认交付', body: '您好。\n请确认周五交付。' };
  const sent: string[] = [];
  let dropResponse = false;
  let grantSend = false;
  let reviewCookies: Record<string, string> = {};
  const codingPrompt = '在沙箱内验证 Gmail 发信与本地编码工具共存';
  const codingTools = ['bash', 'edit', 'read', 'write'];
  const credentialFiles = [join(directory, 'connector.key'), join(directory, 'app.sqlite')];
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  let localHealthUrl = '';
  let offeredCodingTools: string[] = [];
  provider(t, (url, options) => {
    if (url.pathname === '/token' && grantSend) return Response.json({ ...token, scope: [...scopes, ...googleScopes.gmailSend].join(' ') });
    if (!url.pathname.endsWith('/messages/send')) return undefined;
    assert.equal(options?.method, 'POST');
    const { raw } = z.object({ raw: z.string() }).parse(JSON.parse(String(options?.body)));
    sent.push(Buffer.from(raw, 'base64url').toString());
    if (dropResponse) throw new Error('response lost after Gmail was called');
    return Response.json({ id: 'sent-message', threadId: 'sent-thread' });
  });
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const input = z.object({ messages: z.object({ role: z.string() }).array(), tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional() }).parse(JSON.parse(text));
    const name = input.tools?.map((tool) => tool.function.name) ?? [];
    assert.ok(name.includes('propose_email'));
    for (const secret of Object.values(reviewCookies)) assert.ok(!text.includes(secret));
    const toolResults = input.messages.filter((item) => item.role === 'tool').length;
    const coding = text.includes(codingPrompt);
    if (coding) offeredCodingTools = name.filter((tool) => codingTools.includes(tool)).sort();
    const codingSteps = [
      { name: 'write', arguments: { path: 'gmail-srt.txt', content: 'workspace file' } },
      { name: 'edit', arguments: { path: 'gmail-srt.txt', edits: [{ oldText: 'workspace file', newText: 'edited workspace file' }] } },
      { name: 'read', arguments: { path: 'gmail-srt.txt' } },
      ...credentialFiles.map((path) => ({ name: 'read', arguments: { path } })),
      { name: 'bash', arguments: { command: [
        ...credentialFiles.map((path) => `if cat ${quote(path)} >/dev/null 2>&1; then exit 31; fi`),
        `if curl --noproxy '*' --max-time 3 -fsS ${quote(localHealthUrl)}; then exit 32; else test "$?" -eq 7; fi`,
      ].join('\n') } },
    ];
    const step = coding ? codingSteps[toolResults] : toolResults === 0 ? { name: 'propose_email', arguments: content } : undefined;
    const delta = step && name.includes(step.name) ? {
      role: 'assistant', tool_calls: [{ index: 0, id: coding ? `coding-${toolResults}` : 'mail-call', type: 'function',
        function: { name: step.name, arguments: JSON.stringify(step.arguments) } }],
    } : { role: 'assistant', content: '检查完成。' };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const listenAddress = model.address();
  assert.ok(listenAddress && typeof listenAddress === 'object');
  const config = readConfig({ HALO_DATA_DIR: directory, GOOGLE_CLIENT_ID: oauth.clientId, GOOGLE_CLIENT_SECRET: oauth.clientSecret });
  let server = await createServer(config);

  async function authorize(request: NonNullable<ConnectorAuthorizeRequest>, expected: string[]) {
    const start = await server.inject({ method: 'POST', url: '/api/connectors/gmail/authorize', headers, payload: request });
    assert.equal(start.statusCode, 200, start.body);
    const url = new URL(connectorAuthorizeResponse.parse(start.json()).url);
    assert.deepEqual((url.searchParams.get('scope') ?? '').split(' ').sort(), ['openid', 'email', ...expected].sort());
    if (request.granular) assert.equal(url.searchParams.get('enable_granular_consent'), 'true');
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const callback = await server.inject({ url: `${googleCallbackPath}?state=${url.searchParams.get('state')}&code=code`, cookies: { [cookie.name]: cookie.value } });
    assert.equal(callback.statusCode, 303);
    const session = callback.cookies.find((item) => item.name === 'halo_mail_reviewer');
    if (session) {
      assert.equal(session.httpOnly, true);
      assert.equal(session.sameSite, 'Strict');
      reviewCookies = { [session.name]: session.value };
    }
    return new URLSearchParams(new URL(String(callback.headers.location), address).hash.slice(1)).get('result');
  }
  async function drafts() {
    return mailDraftList.parse((await server.inject('/api/mail-drafts')).json()).drafts;
  }
  async function waitFor(runId: string, state: z.infer<typeof mailDraft>['state']) {
    for (let attempt = 0; attempt < 160; attempt++) {
      const result = (await drafts()).find((draft) => draft.runId === runId && draft.state === state);
      if (result) return result;
      await setTimeout(35);
    }
    assert.fail(`Expected draft ${runId} to reach ${state}`);
  }
  async function submit(prompt: string) {
    const item = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: prompt } })).json());
    const response = await server.inject({ method: 'POST', url: `/api/threads/${item.id}/runs`, headers, payload: { key: randomUUID(), prompt } });
    assert.equal(response.statusCode, 202, response.body);
    return run.parse(response.json());
  }
  async function propose(prompt: string) {
    const task = await submit(prompt);
    const draft = await waitFor(task.id, 'pending');
    for (let attempt = 0; attempt < 160; attempt++) {
      const view = runView.parse((await server.inject(`/api/runs/${task.id}`)).json());
      if (view.run.status === 'succeeded') return draft;
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Task failed');
      await setTimeout(35);
    }
    assert.fail('The draft task did not finish');
  }
  function decision(draft: z.infer<typeof mailDraft>, decision = 'approve', cookies = reviewCookies, source = reviewer) {
    return server.inject({ method: 'POST', url: `/api/mail-drafts/${draft.id}/decision`, headers: source, cookies, payload: { decision, version: draft.version } });
  }

  try {
    await configureModel(server, { model: 'fixture', baseUrl: `http://127.0.0.1:${listenAddress.port}/v1` });
    const gmailSelection: NonNullable<ConnectorAuthorizeRequest> = { service: 'gmail', granular: true };
    const gmailScopes = [...googleScopes.gmail, ...googleScopes.gmailSend];
    assert.equal(await authorize(gmailSelection, gmailScopes), 'connected');
    const gmailBeforeSend = connectorView.parse((await server.inject('/api/connectors/gmail')).json());
    assert.equal(gmailBeforeSend.capabilities?.find((c) => c.id === 'gmailSend')?.status.status, 'disconnected');
    const first = await propose('写邮件并交给我审批');
    assert.equal(await authorize({ gmailPermissions: ['gmail', 'gmailSend'] }, [...googleScopes.gmail, ...googleScopes.gmailSend]), 'denied');
    assert.deepEqual(reviewCookies, {});
    grantSend = true;
    assert.equal(await authorize(gmailSelection, gmailScopes), 'connected');
    const connection = connectorView.parse((await server.inject('/api/connectors/gmail')).json());
    assert.equal(connection.capabilities?.find((c) => c.id === 'gmail')?.status.status, 'connected');
    assert.equal(connection.capabilities?.find((c) => c.id === 'gmailSend')?.status.status, 'connected');
    assert.equal(mailDraftList.parse((await server.inject('/api/mail-drafts')).json()).reviewEnabled, false);
    assert.equal(mailDraftList.parse((await server.inject({ url: '/api/mail-drafts', cookies: reviewCookies })).json()).reviewEnabled, true);

    localHealthUrl = await server.listen({ host: '127.0.0.1', port: 0 }) + '/health';
    assert.equal((await fetch(localHealthUrl)).status, 200);
    for (const path of credentialFiles) assert.ok((await stat(path)).size > 0);
    const codingTask = await submit(codingPrompt);
    const events = await server.inject(`/api/runs/${codingTask.id}/events`);
    const lastEvent = events.body.split('\n').findLast((line) => line.startsWith('data: '));
    assert.ok(lastEvent);
    const coding = runView.parse(JSON.parse(lastEvent.slice(6)));
    assert.equal(coding.run.status, 'succeeded', JSON.stringify({ error: coding.run.error, items: coding.items }));
    assert.deepEqual(offeredCodingTools, codingTools);
    assert.deepEqual(coding.accessRequests, []);
    const codingItems = coding.items.filter((item) => item.kind === 'tool');
    assert.deepEqual(codingItems.map(({ name, state }) => [name, state]), [
      ['write', 'done'], ['edit', 'done'], ['read', 'done'], ['read', 'error'], ['read', 'error'], ['bash', 'done'],
    ]);
    assert.match(codingItems[2]?.text ?? '', /edited workspace file/);
    assert.equal(await readFile(join(directory, '.halo', 'workspace', 'gmail-srt.txt'), 'utf8'), 'edited workspace file');
    assert.match(codingItems.at(-1)?.text ?? '', /curl: \(7\)/);

    assert.equal(first.from, identity.email);
    assert.deepEqual(first.to, content.to);
    assert.equal(sent.length, 0);
    assert.equal((await decision(first, 'approve', {})).statusCode, 403);
    assert.equal((await decision(first, 'approve', { halo_mail_reviewer: 'b'.repeat(43) })).statusCode, 403);
    assert.equal((await decision(first, 'approve', reviewCookies, { ...reviewer, origin: 'https://other.example' })).statusCode, 403);
    assert.equal(sent.length, 0);
    const editedContent = { ...content, to: ['corrected@example.com'], body: '修改后的正文。' };
    const edit = await server.inject({ method: 'PATCH', url: `/api/mail-drafts/${first.id}`, headers: reviewer, cookies: reviewCookies,
      payload: { version: first.version, content: editedContent } });
    assert.equal(edit.statusCode, 200, edit.body);
    const current = mailDraft.parse(edit.json());
    assert.equal(current.version, first.version + 1);
    assert.equal((await decision(first)).statusCode, 409);
    assert.equal(sent.length, 0);
    await server.close();
    server = await createServer(config);
    for (const answer of await Promise.all([decision(current), decision(current)])) assert.equal(answer.statusCode, 200, answer.body);
    const receipt = await waitFor(current.runId, 'submitted');
    assert.equal(receipt.messageId, 'sent-message');
    assert.equal(receipt.gmailThreadId, 'sent-thread');
    assert.equal(sent.length, 1);
    const firstMessage = sent[0] ?? '';
    assert.match(firstMessage, /To: corrected@example\.com/);
    assert.ok(firstMessage.includes(Buffer.from(content.subject).toString('base64')));
    const encoded = firstMessage.split('\r\n\r\n')[1] ?? '';
    assert.equal(Buffer.from(encoded, 'base64').toString(), editedContent.body);

    const rejected = await propose('写一封会被拒绝的邮件');
    assert.equal((await decision(rejected, 'reject')).statusCode, 200);
    await waitFor(rejected.runId, 'rejected');
    const uncertain = await propose('写一封响应会丢失的邮件');
    dropResponse = true;
    assert.equal((await decision(uncertain)).statusCode, 200);
    await waitFor(uncertain.runId, 'unknown');
    assert.equal(sent.length, 2);
    await server.close();
    server = await createServer(config);
    await waitFor(uncertain.runId, 'unknown');
    assert.equal((await decision(uncertain)).statusCode, 200);

    const revoked = await propose('写一封授权撤回前的邮件');
    assert.equal((await server.inject({ method: 'DELETE', url: '/api/connectors/gmailSend', headers })).statusCode, 200);
    await waitFor(revoked.runId, 'stale');
    assert.equal((await decision(revoked)).statusCode, 403);
    assert.equal(sent.length, 2);
    assert.equal(mailContent.safeParse({ ...content, subject: 'header\r\nBcc: a@example.com' }).success, false);
    assert.equal(mailContent.safeParse({ ...content, to: ['a@example.com\n'] }).success, false);
  } finally {
    await server.close();
    model.closeAllConnections();
    model.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('send-only Gmail selection preserves Calendar and grants review only to the consenting browser', async (t) => {
  const { connectors } = await fixture(t);
  let sendOnly = false;
  provider(t, (url) => url.pathname === '/token' && sendOnly
    ? Response.json({ ...token, scope: [...googleScopes.calendar, ...googleScopes.gmailSend].join(' ') }) : undefined);
  await connect(connectors, 'calendar');
  const calendarRevision = connectors.serviceRevision('calendar');
  sendOnly = true;
  const authorization = connectors.beginAuthorize('gmail', origin, { service: 'gmail', granular: true });
  assert.equal(authorization.kind, 'popup');
  assert.equal(connectors.protectsSendCredentials(), true);
  const requested = new URL(authorization.url).searchParams.get('scope') ?? '';
  assert.ok(googleScopes.gmailSend.every((scope) => requested.includes(scope)));
  assert.ok(googleScopes.calendar.every((scope) => requested.includes(scope)));
  assert.ok(googleScopes.gmail.every((scope) => requested.includes(scope)));
  const cookie = await connectors.completeGoogleAuthorization({ state: authorization.state, code: 'fixture-code' }, authorization.cookie);
  assert.ok(cookie);
  assert.equal(connectors.serviceRevision('gmail'), null);
  assert.equal(connectors.serviceRevision('calendar'), calendarRevision);
  assert.notEqual(connectors.serviceRevision('gmailSend'), null);
  assert.equal(connectors.canReviewMail(undefined), false);
  assert.equal(connectors.canReviewMail(cookie), true);
  connectors.disconnectService('gmailSend');
  assert.equal(connectors.canReviewMail(cookie), false);
  assert.equal(connectors.protectsSendCredentials(), true);
  await connectors.disconnectProvider('google');
  assert.equal(connectors.protectsSendCredentials(), false);
});

test('mail recovery resumes queued work and quarantines interrupted sends and backup approvals', async (t) => {
  const { store, directory } = await fixture(t);
  const sender = { from: identity.email, account: identity.sub, grant: randomUUID() };
  const content = { to: ['person@example.com'], subject: 'Status', body: 'Please confirm.' };
  function draft() {
    const run = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: 'Prepare a mail draft' });
    return store.mail.create(run.id, run.revision, sender, content);
  }
  const sending = draft();
  const queued = draft();
  const pending = draft();
  store.mail.decide(sending.id, sending.version, 'approve');
  assert.ok(store.mail.claim(sending));
  store.mail.decide(queued.id, queued.version, 'approve');
  store.mail.recover();
  assert.equal(store.mail.get(sending.id)?.state, 'unknown');
  assert.equal(store.mail.next()?.id, queued.id);
  const db = new DatabaseSync(join(directory, 'app.sqlite'));
  try { MailDrafts.quarantineBackup(db); } finally { db.close(); }
  assert.equal(store.mail.get(pending.id)?.state, 'stale');
  assert.equal(store.mail.get(queued.id)?.state, 'unknown');
  assert.equal(store.mail.next(), undefined);
});
