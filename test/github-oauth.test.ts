import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { GitHubOAuth, githubCallbackPath } from '../apps/server/connectors/auth/github-oauth.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { createServer } from '../apps/server/http.ts';
import { createConnectorWatchSourceReader } from '../apps/server/watches/sources.ts';
import { WatchWorker } from '../apps/server/watches/worker.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView } from '../packages/contracts/index.ts';

const origin = 'http://127.0.0.1:8788';
const oauth = { clientId: 'fixture-client', clientSecret: 'fixture-client-secret', callbackUrl: `${origin}${githubCallbackPath}` };
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };
const token = { access_token: 'ghu_fixture_access', expires_in: 28800, refresh_token: 'ghr_fixture_refresh', refresh_token_expires_in: 15897600 };
const secrets = /fixture-client-secret|ghu_fixture|ghr_fixture/;

test('OAuth configuration requires both credentials and a secure, fixed callback origin', () => {
  assert.equal(readConfig({ HALO_DEMO: '1' }).github, undefined);
  assert.equal(readConfig({ HALO_DEMO: '1', GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' }).github, undefined);
  const env = { HALO_DEMO: '1', GITHUB_CLIENT_ID: oauth.clientId, GITHUB_CLIENT_SECRET: oauth.clientSecret };
  assert.deepEqual(readConfig(env).github, oauth);
  assert.equal(readConfig({ ...env, HALO_ORIGIN: 'https://halo.example.com' }).github?.callbackUrl, `https://halo.example.com${githubCallbackPath}`);
  assert.throws(() => readConfig({ ...env, GITHUB_CLIENT_SECRET: '' }));
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://halo.example.com' }));
});

test('authorization binds browser state and PKCE, saves encrypted credentials, and survives reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-'));
  let store = new Store(join(directory, 'app.sqlite'));
  let connectors = new ConnectorManager(store, directory, { github: oauth, origin });
  const authorization = connectors.beginAuthorize('github', origin);
  assert.equal(authorization.kind, 'redirect');
  const url = new URL(authorization.url);
  const state = url.searchParams.get('state');
  assert.ok(state);
  assert.equal(url.origin, 'https://github.com');
  assert.equal(url.searchParams.get('redirect_uri'), oauth.callbackUrl);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.has('scope'), false);
  assert.match(authorization.cookie, /HttpOnly; SameSite=Lax; Max-Age=600/);
  assert.doesNotMatch(authorization.url, secrets);
  const cookie = authorization.cookie.split(';')[0];
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://github.com/login/oauth/access_token') {
      exchanges += 1;
      assert.equal(options?.method, 'POST');
      const form = new URLSearchParams(String(options?.body));
      assert.equal(form.get('client_id'), oauth.clientId);
      assert.equal(form.get('client_secret'), oauth.clientSecret);
      assert.equal(form.get('code'), 'fixture-code');
      assert.equal(form.get('redirect_uri'), oauth.callbackUrl);
      assert.equal(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'), url.searchParams.get('code_challenge'));
      assert.equal(options?.redirect, 'error');
      return Response.json(token);
    }
    assert.equal(input, 'https://api.github.com/user');
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${token.access_token}`);
    return Response.json({ login: 'octocat' });
  });
  try {
    await assert.rejects(connectors.completeGitHubAuthorization({ state, code: 'fixture-code' }, undefined), /校验失败/);
    await assert.rejects(connectors.completeGitHubAuthorization({ state: 'x'.repeat(43), code: 'fixture-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 0);
    await connectors.completeGitHubAuthorization({ state, code: 'fixture-code' }, cookie);
    assert.equal(exchanges, 1);
    assert.equal(connectors.view('github').connection.status, 'connected');
    assert.doesNotMatch(JSON.stringify(connectors.view('github')), secrets);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('github')), secrets);
    await assert.rejects(connectors.completeGitHubAuthorization({ state, code: 'fixture-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 1);
    await connectors.close();
    store.close();
    store = new Store(join(directory, 'app.sqlite'));
    connectors = new ConnectorManager(store, directory, { github: oauth, origin });
    assert.equal((await connectors.check('github')).connection.status, 'connected');
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cancellation, expiry, malformed provider responses, and disconnect never establish a connection', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-errors-'));
  const store = new Store(':memory:');
  const connectors = new ConnectorManager(store, directory, { github: oauth, origin });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests += 1; return Response.json({ error: 'bad_verification_code', error_description: oauth.clientSecret }); });
  const begin = () => {
    const value = connectors.beginAuthorize('github', origin);
    return { state: new URL(value.url).searchParams.get('state'), cookie: value.cookie.split(';')[0] };
  };
  try {
    const denied = begin();
    await assert.rejects(connectors.completeGitHubAuthorization({ state: denied.state, error: 'access_denied' }, denied.cookie), /已取消/);
    assert.equal(requests, 0);
    const expired = begin();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(connectors.completeGitHubAuthorization({ state: expired.state, code: 'fixture' }, expired.cookie), /已过期/);
    t.mock.timers.reset();
    const invalid = begin();
    await assert.rejects(connectors.completeGitHubAuthorization({ state: invalid.state, code: 'fixture' }, invalid.cookie), /GitHub 授权失败/);
    assert.equal(requests, 1);
    t.mock.method(globalThis, 'fetch', async () => Response.json(token));
    const cancelled = begin();
    const completion = connectors.completeGitHubAuthorization({ state: cancelled.state, code: 'fixture' }, cancelled.cookie);
    connectors.disconnectService('github');
    await assert.rejects(completion, /取代/);
    assert.equal(connectors.view('github').connection.status, 'disconnected');
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('refresh rotates encrypted credentials once for concurrent readers and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-refresh-'));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  let connectors = new ConnectorManager(store, directory, { github: oauth, origin });
  let refreshes = 0;
  let refreshResponse = Promise.resolve(Response.json({ ...token, access_token: 'ghu_fixture_next', refresh_token: 'ghr_fixture_next' }));
  let failRefresh = false;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://github.com/login/oauth/access_token') {
      const form = new URLSearchParams(String(options?.body));
      if (form.get('grant_type') === 'refresh_token') {
        refreshes += 1;
        assert.equal(form.get('refresh_token'), refreshes === 1 ? token.refresh_token : 'ghr_fixture_next');
        return failRefresh ? Response.json({ error: 'bad_refresh_token' }) : refreshResponse;
      }
      return Response.json({ ...token, expires_in: 1 });
    }
    return Response.json({ login: 'octocat' });
  });
  try {
    const authorization = connectors.beginAuthorize('github', origin);
    await connectors.completeGitHubAuthorization({ state: new URL(authorization.url).searchParams.get('state'), code: 'fixture' }, authorization.cookie.split(';')[0]);
    const previous = store.connectors.getAccount('github')?.encryptedCredential;
    await connectors.close();
    store.close();
    store = new Store(path);
    connectors = new ConnectorManager(store, directory, { github: oauth, origin });
    await Promise.all([connectors.check('github'), connectors.check('github')]);
    assert.equal(refreshes, 1);
    assert.notEqual(store.connectors.getAccount('github')?.encryptedCredential, previous);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('github')), secrets);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 9 * 60 * 60_000 });
    failRefresh = true;
    await assert.rejects(connectors.check('github'), { statusCode: 401, message: /授权失败/ });
    store.setPermissions({ ...store.getPermissions(), github: 'allow' });
    const snapshot = connectors.watchConnectorSnapshot('github');
    assert.ok(snapshot.binding);
    const watch = store.watches.create({
      title: 'Issue', timezone: 'UTC', intervalMinutes: 15,
      rule: { kind: 'github.issue_state', owner: 'octo', repository: 'halo', number: 1 },
    });
    store.watches.enable(watch.id, watch.version, snapshot.binding.serviceRevision, snapshot);
    const worker = new WatchWorker({
      store, connectorSnapshot: (service) => connectors.watchConnectorSnapshot(service),
      reader: createConnectorWatchSourceReader((service, expected, action) => connectors.withWatchAccessToken(service, expected, action)),
      onAuthFailure: (service, revision, message) => connectors.markWatchAuthFailure(service, revision, message),
    });
    try {
      assert.equal(await worker.tick(), 1);
      await worker.drain();
      assert.partialDeepStrictEqual(store.watches.get(watch.id), { status: 'blocked', statusReason: 'auth_invalid' });
      assert.equal(store.watches.getState(watch.id)?.nextCheckAt, null);
      assert.equal(await worker.tick(), 0);
    } finally { await worker.close(); }
    assert.equal(connectors.view('github').connection.status, 'error');
    failRefresh = false;
    let finish: (response: Response) => void = () => { throw new Error('Refresh not started'); };
    refreshResponse = new Promise((resolve) => { finish = resolve; });
    const refreshing = connectors.check('github');
    connectors.disconnectService('github');
    finish(Response.json(token));
    await assert.rejects(refreshing, /连接已更改/);
    assert.equal(connectors.view('github').connection.status, 'disconnected');
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('OAuth routes protect initiation, bind cookies, clear callbacks, and return to connection settings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-api-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const server = await createServer(readConfig({ HALO_DEMO: '1', HALO_DATA_DIR: directory,
    GITHUB_CLIENT_ID: oauth.clientId, GITHUB_CLIENT_SECRET: oauth.clientSecret }));
  const url = '/api/connectors/github/authorize';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    calls += 1;
    return Response.json(input === 'https://github.com/login/oauth/access_token' ? token : { login: 'octocat' });
  });
  try {
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json()).configured, true);
    assert.equal((await server.inject({ method: 'POST', url })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://evil.example' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { 'x-halo-request': '1', host: 'localhost:8788' } })).statusCode, 400);
    const start = await server.inject({ method: 'POST', url, headers });
    assert.equal(start.statusCode, 200);
    assert.equal(start.headers['cache-control'], 'no-store');
    const parsedStart = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsedStart.kind, 'redirect');
    const state = new URL(parsedStart.url).searchParams.get('state');
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const callback = `${githubCallbackPath}?code=fixture-code&state=${state}`;
    const rejected = await server.inject({ url: callback });
    assert.equal(rejected.headers.location, '/settings?section=connectors&github=expired');
    assert.equal(calls, 0);
    const completed = await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } });
    assert.equal(completed.statusCode, 303);
    assert.equal(completed.headers.location, '/settings?section=connectors&github=connected');
    assert.match(String(completed.headers['set-cookie']), /Max-Age=0/);
    assert.doesNotMatch(completed.body + JSON.stringify(completed.headers), /fixture-code|fixture-client-secret|ghu_fixture|ghr_fixture/);
    const view = connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json());
    assert.equal(view.connection.status, 'connected');
    if (view.connection.status === 'connected') assert.equal(view.connection.accountLabel, 'octocat');
    assert.equal((await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } })).headers.location, '/settings?section=connectors&github=expired');
    const another = await server.inject({ method: 'POST', url, headers });
    const nextCookie = another.cookies[0];
    assert.ok(nextCookie);
    const denied = await server.inject({ url: `${githubCallbackPath}?error=access_denied&state=${new URL(connectorAuthorizeResponse.parse(another.json()).url).searchParams.get('state')}`,
      cookies: { [nextCookie.name]: nextCookie.value } });
    assert.equal(denied.headers.location, '/settings?section=connectors&github=denied');
    const stillConnected = connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json());
    assert.equal(stillConnected.connection.status, 'connected');
    const secure = new GitHubOAuth({ ...oauth, callbackUrl: `https://halo.example.com${githubCallbackPath}` });
    assert.match(secure.begin(1).cookie, /^__Host-halo_github_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('unconfigured authorization starts registration and does not affect existing token connections', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-unconfigured-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const server = await createServer(readConfig({ HALO_DEMO: '1', HALO_DATA_DIR: directory }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  try {
    const registration = await server.inject({ method: 'POST', url: '/api/connectors/github/authorize', headers });
    assert.equal(registration.statusCode, 200);
    assert.equal(connectorAuthorizeResponse.parse(registration.json()).kind, 'form_post');
    assert.equal((await server.inject({ method: 'PUT', url: '/api/connectors/github/token', headers, payload: { token: 'github_pat_fixture' } })).statusCode, 200);
    assert.equal(connectorView.parse((await server.inject({ method: 'POST', url: '/api/connectors/github/check', headers })).json()).connection.status, 'connected');
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('GitHub token exchange distinguishes invalid credentials from temporary and malformed responses', async (t) => {
  const github = new GitHubOAuth(oauth);
  let response: Response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const [providerResponse, statusCode] of [
    [new Response(null, { status: 401 }), 401],
    [Response.json({ error: 'invalid_grant' }, { status: 400 }), 401],
    [Response.json({ error: 'temporarily_unavailable' }), 502],
    [Response.json({ error: 'bad_refresh_token' }, { status: 503 }), 502],
    [Response.json({}), 502],
  ] as const) {
    response = providerResponse;
    await assert.rejects(github.exchange({ grant_type: 'refresh_token' }), { statusCode });
  }
});
