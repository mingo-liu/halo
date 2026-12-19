import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { githubCallbackPath } from '../apps/server/connectors/auth/github-oauth.ts';
import { googleCallbackPath, googleScopes } from '../apps/server/connectors/auth/google-oauth.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { Store } from '../apps/server/storage/store.ts';

test('ConnectorCredentials caches valid 32-byte key in memory and avoids caching invalid states', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-creds-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyPath = join(directory, 'connector.key');

  const creds = new ConnectorCredentials(directory);

  // Missing key on decrypt fails without caching invalid state.
  assert.throws(() => creds.decrypt('not-used'), { statusCode: 503 });

  // Invalid-length key fails without caching invalid state.
  await writeFile(keyPath, randomBytes(16), { mode: 0o600 });
  assert.throws(() => creds.decrypt('not-used'), { statusCode: 503 });
  assert.throws(() => creds.encrypt('secret'), { statusCode: 503 });

  // Remove invalid file; first encrypt lazily creates connector.key and caches it.
  await unlink(keyPath);
  const sealedFirst = creds.encrypt('first-secret');
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600);

  // Second instance loads existing key on first decrypt and caches it.
  const reader = new ConnectorCredentials(directory);
  assert.equal(reader.decrypt(sealedFirst), 'first-secret');

  // Removing connector.key proves neither cached instance hits disk on subsequent operations.
  await unlink(keyPath);
  const sealedSecond = creds.encrypt('second-secret');
  assert.equal(creds.decrypt(sealedSecond), 'second-secret');
  assert.equal(reader.decrypt(sealedSecond), 'second-secret');
  assert.equal(reader.decrypt(creds.encrypt('third-secret')), 'third-secret');

  // A fresh instance (simulating restart) sees the missing key.
  const restarted = new ConnectorCredentials(directory);
  assert.throws(() => restarted.decrypt(sealedFirst), { statusCode: 503 });
});

test('ConnectorManager decrypts GitHub and Google credentials only once per token retrieval', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-single-decrypt-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const origin = 'http://127.0.0.1:8788';
  const manager = new ConnectorManager(store, directory, {
    origin,
    mailEnabled: true,
    github: {
      clientId: 'gh-client',
      clientSecret: 'gh-secret',
      callbackUrl: `${origin}${githubCallbackPath}`,
    },
    google: {
      clientId: 'google-client',
      clientSecret: 'google-secret',
      callbackUrl: `${origin}${googleCallbackPath}`,
    },
  });
  t.after(async () => {
    await manager.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url === 'https://api.github.com/user') {
      return Response.json({ login: 'octocat' });
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({
        access_token: 'ghu_refreshed',
        expires_in: 28800,
        refresh_token: 'ghr_refreshed',
        refresh_token_expires_in: 15897600,
      });
    }
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({
        access_token: 'google_refreshed',
        expires_in: 3600,
        scope: ['openid', 'email', ...googleScopes.gmail, ...googleScopes.gmailSend].join(' '),
        token_type: 'Bearer',
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });

  const decryptSpy = t.mock.method(ConnectorCredentials.prototype, 'decrypt');

  // 1. GitHub PAT: withAccessToken and withWatchAccessToken each decrypt once.
  await manager.connectWithToken('github', { token: 'ghp_fixture' });
  store.setPermissions({ ...store.getPermissions(), github: 'allow', gmail: 'allow' });
  decryptSpy.mock.resetCalls();

  const patToken = await manager.withAccessToken('github', async (token) => token);
  assert.equal(patToken, 'ghp_fixture');
  assert.equal(decryptSpy.mock.callCount(), 1);

  const ghSnapshot = manager.watchConnectorSnapshot('github');
  assert.ok(ghSnapshot.binding);
  decryptSpy.mock.resetCalls();
  const watchPatToken = await manager.withWatchAccessToken('github', ghSnapshot.binding, async (token) => token);
  assert.equal(watchPatToken, 'ghp_fixture');
  assert.equal(decryptSpy.mock.callCount(), 1);

  // 2. GitHub OAuth refreshable credential: single decrypt even when refreshing.
  const seedCreds = new ConnectorCredentials(directory);
  const now = Date.now();
  store.connectors.saveAccount({
    providerId: 'github',
    accountKey: 'default',
    subject: 'octocat',
    label: 'octocat',
    encryptedCredential: seedCreds.encrypt(JSON.stringify({
      accessToken: 'ghu_expired',
      expiresAt: now - 1000,
      refreshToken: 'ghr_old',
      refreshExpiresAt: now + 3_600_000,
    })),
    metadata: { authKind: 'oauth' },
    updatedAt: now,
  });
  decryptSpy.mock.resetCalls();
  const refreshedGhToken = await manager.withAccessToken('github', async (token) => token);
  assert.equal(refreshedGhToken, 'ghu_refreshed');
  assert.equal(decryptSpy.mock.callCount(), 1);

  // 3. Google: withAccessToken, mailToken, withWatchAccessToken, and refresh each decrypt once.
  const googleGrant = randomUUID();
  store.connectors.saveAccountAndServices(
    {
      providerId: 'google',
      accountKey: 'default',
      subject: 'sub-1',
      label: 'alice@example.com',
      encryptedCredential: seedCreds.encrypt(JSON.stringify({
        accessToken: 'google_valid',
        refreshToken: 'google_refresh',
        expiresAt: now + 3_600_000,
        scopes: ['openid', 'email', ...googleScopes.gmail, ...googleScopes.gmailSend],
        clientId: 'google-client',
        sendCapable: true,
        refreshExpiresAt: null,
      })),
      metadata: { sendCapable: true },
      updatedAt: now,
    },
    [
      {
        serviceId: 'gmail',
        providerId: 'google',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      },
      {
        serviceId: 'gmailSend',
        providerId: 'google',
        accountKey: 'default',
        revision: googleGrant,
        checkedAt: now,
        message: '',
        state: {},
      },
    ],
  );

  decryptSpy.mock.resetCalls();
  const googleToken = await manager.withAccessToken('gmail', async (token) => token);
  assert.equal(googleToken, 'google_valid');
  assert.equal(decryptSpy.mock.callCount(), 1);

  decryptSpy.mock.resetCalls();
  const mailAccessToken = await manager.mailToken(manager.mailSender());
  assert.equal(mailAccessToken, 'google_valid');
  assert.equal(decryptSpy.mock.callCount(), 1);

  const gmailSnapshot = manager.watchConnectorSnapshot('gmail');
  assert.ok(gmailSnapshot.binding);
  decryptSpy.mock.resetCalls();
  const watchGoogleToken = await manager.withWatchAccessToken('gmail', gmailSnapshot.binding, async (token) => token);
  assert.equal(watchGoogleToken, 'google_valid');
  assert.equal(decryptSpy.mock.callCount(), 1);

  // Expired Google token refresh also decrypts only once.
  const savedGoogle = store.connectors.getAccount('google');
  assert.ok(savedGoogle);
  store.connectors.saveAccount({
    ...savedGoogle,
    encryptedCredential: seedCreds.encrypt(JSON.stringify({
      accessToken: 'google_expired',
      refreshToken: 'google_refresh',
      expiresAt: now - 1000,
      scopes: ['openid', 'email', ...googleScopes.gmail, ...googleScopes.gmailSend],
      clientId: 'google-client',
      sendCapable: true,
      refreshExpiresAt: null,
    })),
  });
  decryptSpy.mock.resetCalls();
  const refreshedGoogleToken = await manager.withAccessToken('gmail', async (token) => token);
  assert.equal(refreshedGoogleToken, 'google_refreshed');
  assert.equal(decryptSpy.mock.callCount(), 1);
});
