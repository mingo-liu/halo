import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { OAuthCredential } from '@earendil-works/pi-ai';
import { chatGPTOAuth, validateOpenAIIdentity } from '../apps/server/models/openai-auth.ts';
import { readConfig } from '../apps/server/config.ts';
import { ModelService } from '../apps/server/models/service.ts';
import { Store } from '../apps/server/storage/store.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
function identity(nonce: string, clientId: string, overrides: Record<string, unknown> = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', sub: 'fixture-subject', aud: clientId,
    exp: Date.now() / 1000 + 3600, iat: Date.now() / 1000, nonce, ...overrides })).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

test('OpenAI identity validation verifies signature, issuer, audience, nonce and expiry', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ keys: [jwk] }));
  const signal = AbortSignal.timeout(1000);
  assert.equal(await validateOpenAIIdentity(identity('nonce', 'client'), 'client', 'nonce', signal), 'fixture-subject');
  for (const overrides of [{ iss: 'https://attacker.invalid' }, { aud: 'other-client' }, { nonce: 'other-nonce' }, { exp: 1 },
    { iat: Date.now() / 1000 + 600 }, { aud: ['client', 'other'], azp: 'other' }]) {
    await assert.rejects(validateOpenAIIdentity(identity('nonce', 'client', overrides), 'client', 'nonce', signal));
  }
  const parts = identity('nonce', 'client').split('.');
  parts[1] = Buffer.from(JSON.stringify({ sub: 'tampered' })).toString('base64url');
  await assert.rejects(validateOpenAIIdentity(parts.join('.'), 'client', 'nonce', signal));
  await assert.rejects(validateOpenAIIdentity('not-a-jwt', 'client', 'nonce', signal));
});

test('ChatGPT registration uses PKCE and a stable host, verifies consent and reuses issued client registration', async (t) => {
  let current: OAuthCredential | undefined;
  let authorization: URL | undefined;
  const hostId = randomUUID();
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/jwks.json')) return Response.json({ keys: [jwk] });
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
    assert.ok(authorization);
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get('client_id'), 'issued-client');
    assert.equal(body.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
    assert.equal(body.get('resource'), 'https://api.openai.com/v1');
    assert.ok(body.get('code_verifier'));
    exchanges++;
    return Response.json({ access_token: 'access-secret', refresh_token: 'refresh-secret', expires_in: 3600,
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      id_token: identity(authorization.searchParams.get('nonce')!, 'issued-client') });
  });
  const auth = chatGPTOAuth(async () => current, () => hostId);
  for (let login = 0; login < 2; login++) {
    current = await auth.login({ signal: AbortSignal.timeout(3000),
      notify(event) {
        if (event.type !== 'auth_url') return;
        authorization = new URL(event.url);
        assert.equal(authorization.searchParams.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
        assert.equal(authorization.searchParams.get('ext_agent_host_id'), `urn:uuid:${hostId}`);
        assert.equal(authorization.searchParams.get('client_id'), login === 0 ? 'dynamic_agent_client' : 'issued-client');
        assert.equal(authorization.searchParams.get('agent_name_hint'), login === 0 ? 'Halo' : null);
        assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(authorization.searchParams.has('id_token_hint'), login > 0);
      },
      async prompt(prompt) {
        assert.equal(prompt.type, 'manual_code');
        assert.ok(authorization);
        const callback = new URL(authorization.searchParams.get('redirect_uri')!);
        assert.equal(callback.hostname, '127.0.0.1');
        assert.equal(callback.pathname, '/auth/callback');
        callback.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, code: 'authorization-code-secret', client_id: 'issued-client' }).toString();
        return callback.href;
      },
    });
    assert.equal(current.subject, 'fixture-subject');
    assert.equal(current.clientId, 'issued-client');
    assert.deepEqual(current.scopes, ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']);
    assert.ok(current.idToken);
  }
  assert.equal(exchanges, 2);
});

test('ChatGPT login rejects mismatched callback state without exchanging tokens and cleans up on cancellation', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not contact a provider'); });
  let url: URL | undefined;
  const auth = chatGPTOAuth(async () => undefined, randomUUID);
  await assert.rejects(auth.login({ signal: AbortSignal.timeout(1000),
    notify(event) { if (event.type === 'auth_url') url = new URL(event.url); },
    async prompt() { assert.ok(url); return `${url.searchParams.get('redirect_uri')}?state=wrong&code=code&client_id=issued`; },
  }), /callback/);
  const controller = new AbortController();
  await assert.rejects(auth.login({ signal: controller.signal,
    notify(event) { if (event.type === 'auth_url') controller.abort(); },
    async prompt(prompt) { prompt.signal?.throwIfAborted(); throw new Error('Cancelled'); },
  }));
  assert.equal(fetch.mock.callCount(), 0);
});

test('ChatGPT browser callbacks return to Halo and report success only after credentials are saved', async (t) => {
  for (const outcome of ['success', 'exchange failure', 'save failure'] as const) await t.test(outcome, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'halo-auth-callback-'));
    const store = new Store(join(directory, 'app.sqlite'));
    const origin = outcome === 'success' ? 'https://halo.example' : 'http://127.0.0.1:8788';
    const service = new ModelService(store, readConfig({ HALO_DATA_DIR: directory,
      ...(outcome === 'success' ? { HALO_ORIGIN: origin } : {}) }));
    t.after(async () => { await service.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
    const request = globalThis.fetch;
    const exchange = Promise.withResolvers<void>();
    t.after(() => exchange.resolve());
    let authorization: URL | undefined;
    let exchanges = 0;
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      if (String(input).endsWith('/.well-known/jwks.json')) return Response.json({ keys: [jwk] });
      assert.equal(String(input), 'https://auth.openai.com/api/accounts/oauth/token');
      exchanges++;
      await exchange.promise;
      if (outcome === 'exchange failure') return Response.json({ error: 'fixture' }, { status: 401 });
      assert.ok(authorization);
      return Response.json({ access_token: 'access-secret', refresh_token: 'refresh-secret', expires_in: 3600,
        scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        id_token: identity(authorization.searchParams.get('nonce')!, 'issued-client') });
    });
    if (outcome === 'save failure') t.mock.method(service.credentials, 'replace', async () => { throw new Error('Fixture storage failure'); });
    const started = service.startLogin('openai-native', 'oauth', {});
    for (let i = 0; i < 100; i++) {
      const event = service.sessions.get(started.id).events.find((event) => event.type === 'auth_url');
      if (event?.type === 'auth_url') { authorization = new URL(event.url); break; }
      await setTimeout(5);
    }
    assert.ok(authorization);
    const callback = new URL(authorization.searchParams.get('redirect_uri')!);
    const favicon = await request(new URL('/favicon.ico', callback), { redirect: 'manual' });
    assert.equal(favicon.status, 404);
    assert.equal(exchanges, 0);
    callback.search = new URLSearchParams({ state: 'wrong-state', code: 'authorization-code-secret', client_id: 'issued-client' }).toString();
    const rejected = await request(callback, { redirect: 'manual' });
    assert.equal(rejected.status, 303);
    assert.equal(new URLSearchParams(new URL(rejected.headers.get('location')!).hash.slice(1)).get('result'), 'invalid');
    assert.equal(service.sessions.get(started.id).status, 'pending');
    assert.equal(exchanges, 0);
    callback.searchParams.set('state', authorization.searchParams.get('state')!);
    const accepted = await request(callback, { redirect: 'manual' });
    assert.equal(accepted.status, 303);
    assert.equal(accepted.headers.get('cache-control'), 'no-store');
    assert.equal(accepted.headers.get('referrer-policy'), 'no-referrer');
    const target = new URL(accepted.headers.get('location')!);
    assert.equal(target.origin, origin);
    assert.equal(target.pathname + target.search, '/settings?section=models');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(target.hash.slice(1))), { modelOAuth: started.id, result: 'received' });
    assert.doesNotMatch(target.href, /authorization-code-secret|access-secret|refresh-secret|state=/);
    assert.equal(service.sessions.get(started.id).status, 'pending');
    assert.equal(await service.credentials.read('openai-native'), undefined);
    exchange.resolve();
    for (let i = 0; i < 100 && service.sessions.get(started.id).status === 'pending'; i++) await setTimeout(5);
    const done = service.sessions.get(started.id);
    assert.equal(done.status, outcome === 'success' ? 'succeeded' : 'failed');
    assert.equal((await service.credentials.read('openai-native'))?.type, outcome === 'success' ? 'oauth' : undefined);
    assert.doesNotMatch(JSON.stringify(done), /authorization-code-secret|access-secret|refresh-secret/);
    assert.equal(exchanges, 1);
    await assert.rejects(request(callback, { signal: AbortSignal.timeout(1000) }));
  });
});
