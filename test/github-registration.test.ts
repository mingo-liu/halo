import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { GitHubRegistration, githubInstalledPath, githubRegistrationPath } from '../apps/server/connectors/auth/github-registration.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView } from '../packages/contracts/connectors.ts';

const origin = 'http://127.0.0.1:8788';
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };
const converted = { client_id: 'fixture-app', client_secret: 'fixture-app-secret', slug: 'halo-fixture', pem: 'private-key-not-needed' };

test('registration disables webhooks without submitting a receiver URL, including on localhost', () => {
  const manifestSchema = z.object({
    hook_attributes: z.object({ active: z.boolean(), url: z.string().optional() }).optional(), callback_urls: z.array(z.url()),
  });
  for (const host of ['http://127.0.0.1:8788', 'http://localhost:8788', 'https://halo.example.com']) {
    const registration = new GitHubRegistration(host).begin(1);
    const manifest = manifestSchema.parse(JSON.parse(registration.fields.manifest ?? ''));
    assert.equal(manifest.hook_attributes, undefined, 'Apps without webhooks must omit hook_attributes; supplying it makes GitHub require a valid public URL.');
    assert.deepEqual(manifest.callback_urls, [`${host}/api/connectors/github/oauth/callback`]);
  }
});

test('one connection action registers a private read-only app, installs it, then completes PKCE authorization', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-registration-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  const config = readConfig({ HALO_DEMO: '1', HALO_DATA_DIR: directory });
  let server = await createServer(config);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    requests += 1;
    assert.equal(options?.redirect, 'error');
    if (input === 'https://api.github.com/app-manifests/fixture-code/conversions') {
      assert.equal(options?.method, 'POST');
      return Response.json(converted, { status: 201 });
    }
    if (input === 'https://github.com/login/oauth/access_token') {
      const body = new URLSearchParams(String(options?.body));
      assert.equal(body.get('client_id'), converted.client_id);
      assert.equal(body.get('client_secret'), converted.client_secret);
      assert.ok(body.get('code_verifier'));
      return Response.json({ access_token: 'ghu_registration_fixture', expires_in: 28800, refresh_token: 'ghr_registration_fixture', refresh_token_expires_in: 15897600 });
    }
    assert.equal(input, 'https://api.github.com/user');
    return Response.json({ login: 'octocat' });
  });
  try {
    const url = '/api/connectors/github/authorize';
    assert.equal((await server.inject({ method: 'POST', url })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url, headers: { ...headers, host: 'evil.example' } })).statusCode, 400);
    const initial = await server.inject({ method: 'POST', url, headers });
    const start = connectorAuthorizeResponse.parse(initial.json());
    assert.equal(start.kind, 'form_post');
    if (start.kind !== 'form_post') throw new Error('Expected app registration');
    const manifest = JSON.parse(start.fields.manifest ?? '');
    assert.equal(manifest.public, false);
    assert.equal(manifest.request_oauth_on_install, false);
    assert.deepEqual(manifest.default_permissions, { metadata: 'read', issues: 'read' });
    assert.equal(manifest.hook_attributes, undefined);
    assert.deepEqual(manifest.default_events, []);
    assert.equal(manifest.setup_url, `http://127.0.0.1:8788${githubInstalledPath}`);
    const state = new URL(start.url).searchParams.get('state');
    const cookie = initial.cookies[0];
    assert.ok(cookie);
    const callback = `${githubRegistrationPath}?code=fixture-code&state=${state}`;
    const rejected = await server.inject({ url: callback });
    assert.match(String(rejected.headers.location), /github=failed$/);
    assert.equal(requests, 0);
    const registered = await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } });
    assert.equal(registered.statusCode, 303);
    assert.match(String(registered.headers.location), /^https:\/\/github.com\/apps\/halo-fixture\/installations\/new\?state=/);
    assert.doesNotMatch(registered.body + JSON.stringify(registered.headers), /fixture-app-secret|private-key-not-needed/);
    assert.equal(requests, 1);
    await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } });
    assert.equal(requests, 1);

    await server.close();
    const store = new Store(join(directory, 'app.sqlite'));
    assert.ok(store.connectors.getApp('github'));
    assert.doesNotMatch(store.connectors.getApp('github') ?? '', /fixture-app|private-key/);
    assert.doesNotMatch(JSON.stringify([...store.exportRecords()]), /fixture-app-secret|private-key/);
    store.close();
    server = await createServer(config);
    const resume = await server.inject({ method: 'POST', url, headers });
    const installation = connectorAuthorizeResponse.parse(resume.json());
    assert.equal(installation.kind, 'redirect');
    assert.match(installation.url, /\/apps\/halo-fixture\/installations\/new/);
    const installCookie = resume.cookies[0];
    assert.ok(installCookie);
    const installed = await server.inject({ url: `${githubInstalledPath}?installation_id=123&state=${new URL(installation.url).searchParams.get('state')}`,
      cookies: { [installCookie.name]: installCookie.value } });
    const authorization = new URL(String(installed.headers.location));
    assert.equal(authorization.pathname, '/login/oauth/authorize');
    assert.equal(authorization.searchParams.get('client_id'), converted.client_id);
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    const oauthCookie = installed.cookies.find((item) => item.name === 'halo_github_oauth');
    assert.ok(oauthCookie);
    const completed = await server.inject({ url: `/api/connectors/github/oauth/callback?code=oauth-code&state=${authorization.searchParams.get('state')}`,
      cookies: { [oauthCookie.name]: oauthCookie.value } });
    assert.equal(completed.headers.location, '/settings?section=connectors&github=connected');
    const view = connectorView.parse((await server.inject({ url: '/api/connectors/github' })).json());
    assert.equal(view.connection.status, 'connected');
    if (view.connection.status === 'connected') assert.equal(view.connection.accountLabel, 'octocat');
    const next = await server.inject({ method: 'POST', url, headers });
    assert.equal(new URL(connectorAuthorizeResponse.parse(next.json()).url).pathname, '/login/oauth/authorize');
    const exported = await server.inject({ url: '/api/data/export', headers });
    assert.equal(exported.statusCode, 200);
    assert.doesNotMatch(exported.body, /fixture-app-secret|private-key-not-needed|ghu_registration_fixture|ghr_registration_fixture/);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

test('expired, malformed, or superseded registration cannot save app credentials', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-registration-errors-'));
  const store = new Store(':memory:');
  const connectors = new ConnectorManager(store, directory, { origin });
  let requests = 0;
  let providerResponse = Promise.resolve(Response.json({ ...converted, slug: '../../evil' }));
  t.mock.method(globalThis, 'fetch', async () => { requests += 1; return providerResponse; });
  const begin = () => {
    const start = connectors.beginAuthorize('github', origin);
    return { state: new URL(start.url).searchParams.get('state'), code: 'fixture-code', cookie: start.cookie.split(';')[0] };
  };
  try {
    const expired = begin();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(connectors.completeGitHubRegistration(expired, expired.cookie), /已过期/);
    assert.equal(requests, 0);
    t.mock.timers.reset();
    const invalid = begin();
    await assert.rejects(connectors.completeGitHubRegistration(invalid, invalid.cookie), /授权失败/);
    assert.equal(store.connectors.getApp('github'), undefined);
    let finish: (response: Response) => void = () => { throw new Error('Registration not started'); };
    providerResponse = new Promise((resolve) => { finish = resolve; });
    const current = begin();
    const pending = connectors.completeGitHubRegistration(current, current.cookie);
    connectors.disconnectService('github');
    finish(Response.json(converted));
    await assert.rejects(pending, /取代/);
    assert.equal(store.connectors.getApp('github'), undefined);
    assert.equal(connectors.view('github').connection.status, 'disconnected');
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});
