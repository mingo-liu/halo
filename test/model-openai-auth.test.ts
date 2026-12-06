import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { OAuthCredential } from '@earendil-works/pi-ai';
import { chatGPTOAuth, validateOpenAIIdentity } from '../apps/server/models/openai-auth.ts';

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
