import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { GitHubConnector } from '../apps/server/connectors/github/github.ts';
import { GitHubOAuth, githubCallbackPath } from '../apps/server/connectors/github/github-oauth.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';

const oauth = { clientId: 'fixture-client', clientSecret: 'fixture-client-secret', callbackUrl: `http://127.0.0.1:8788${githubCallbackPath}` };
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
  let github = new GitHubConnector(store, directory, oauth);
  const authorization = github.beginAuthorization();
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
    await assert.rejects(github.completeAuthorization({ state, code: 'fixture-code' }, undefined), /校验失败/);
    await assert.rejects(github.completeAuthorization({ state: 'x'.repeat(43), code: 'fixture-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 0);
    await github.completeAuthorization({ state, code: 'fixture-code' }, cookie);
    assert.equal(exchanges, 1);
    assert.equal(github.status().status, 'connected');
    assert.doesNotMatch(JSON.stringify(github.status()), secrets);
    assert.doesNotMatch(JSON.stringify(store.getGitHubConnection()), secrets);
    await assert.rejects(github.completeAuthorization({ state, code: 'fixture-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 1);
    store.close(); store = new Store(join(directory, 'app.sqlite'));
    github = new GitHubConnector(store, directory, oauth);
    assert.equal((await github.check()).status, 'connected');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('cancellation, expiry, malformed provider responses, and disconnect never establish a connection', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-errors-'));
  const store = new Store(':memory:');
  const github = new GitHubConnector(store, directory, oauth);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests += 1; return Response.json({ error: 'bad_verification_code', error_description: oauth.clientSecret }); });
  const begin = () => {
    const value = github.beginAuthorization();
    return { state: new URL(value.url).searchParams.get('state'), cookie: value.cookie.split(';')[0] };
  };
  try {
    const denied = begin();
    await assert.rejects(github.completeAuthorization({ state: denied.state, error: 'access_denied' }, denied.cookie), /已取消/);
    assert.equal(requests, 0);
    const expired = begin();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(github.completeAuthorization({ state: expired.state, code: 'fixture' }, expired.cookie), /已过期/);
    t.mock.timers.reset();
    const invalid = begin();
    await assert.rejects(github.completeAuthorization({ state: invalid.state, code: 'fixture' }, invalid.cookie), /GitHub 授权失败/);
    assert.equal(requests, 1);
    t.mock.method(globalThis, 'fetch', async () => Response.json(token));
    const cancelled = begin();
    const completion = github.completeAuthorization({ state: cancelled.state, code: 'fixture' }, cancelled.cookie);
    github.disconnect();
    await assert.rejects(completion, /取代/);
    assert.equal(github.status().status, 'disconnected');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('refresh rotates encrypted credentials once for concurrent readers and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-refresh-'));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  let github = new GitHubConnector(store, directory, oauth);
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
    const authorization = github.beginAuthorization();
    await github.completeAuthorization({ state: new URL(authorization.url).searchParams.get('state'), code: 'fixture' }, authorization.cookie.split(';')[0]);
    const previous = store.getGitHubConnection()?.encryptedToken;
    store.close(); store = new Store(path); github = new GitHubConnector(store, directory, oauth);
    await Promise.all([github.check(), github.check()]);
    assert.equal(refreshes, 1);
    assert.notEqual(store.getGitHubConnection()?.encryptedToken, previous);
    assert.doesNotMatch(JSON.stringify(store.getGitHubConnection()), secrets);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 9 * 60 * 60_000 });
    failRefresh = true;
    await assert.rejects(github.check(), /授权失败/);
    assert.equal(github.status().status, 'error');
    failRefresh = false;
    let finish: (response: Response) => void = () => { throw new Error('Refresh not started'); };
    refreshResponse = new Promise((resolve) => { finish = resolve; });
    const refreshing = github.check();
    github.disconnect();
    finish(Response.json(token));
    await assert.rejects(refreshing, /连接已更改/);
    assert.equal(github.status().status, 'disconnected');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('OAuth routes protect initiation, bind cookies, clear callbacks, and return to connection settings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-oauth-api-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const server = await createServer(readConfig({ HALO_DEMO: '1', HALO_DATA_DIR: directory,
    GITHUB_CLIENT_ID: oauth.clientId, GITHUB_CLIENT_SECRET: oauth.clientSecret }));
  const url = '/api/connectors/github/oauth';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    calls += 1;
    return Response.json(input === 'https://github.com/login/oauth/access_token' ? token : { login: 'octocat' });
  });
  try {
    assert.deepEqual((await server.inject({ url })).json(), { configured: true });
    assert.equal((await server.inject({ method: 'POST', url })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { ...headers, origin: 'https://evil.example' } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { 'x-halo-request': '1', host: 'localhost:8788' } })).statusCode, 400);
    const start = await server.inject({ method: 'POST', url, headers });
    assert.equal(start.statusCode, 200);
    assert.equal(start.headers['cache-control'], 'no-store');
    const state = new URL(start.json().url).searchParams.get('state');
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
    assert.equal((await server.inject({ url: '/api/connectors/github' })).json().login, 'octocat');
    assert.equal((await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } })).headers.location, '/settings?section=connectors&github=expired');
    const another = await server.inject({ method: 'POST', url, headers });
    const nextCookie = another.cookies[0];
    assert.ok(nextCookie);
    const denied = await server.inject({ url: `${githubCallbackPath}?error=access_denied&state=${new URL(another.json().url).searchParams.get('state')}`,
      cookies: { [nextCookie.name]: nextCookie.value } });
    assert.equal(denied.headers.location, '/settings?section=connectors&github=denied');
    assert.equal((await server.inject({ url: '/api/connectors/github' })).json().login, 'octocat');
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
    assert.deepEqual((await server.inject({ url: '/api/connectors/github/oauth' })).json(), { configured: false });
    const registration = await server.inject({ method: 'POST', url: '/api/connectors/github/oauth', headers });
    assert.equal(registration.statusCode, 200);
    assert.equal(registration.json().kind, 'registration');
    assert.equal((await server.inject({ method: 'PUT', url: '/api/connectors/github', headers, payload: { token: 'github_pat_fixture' } })).statusCode, 200);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/github/check', headers })).json().status, 'connected');
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});
