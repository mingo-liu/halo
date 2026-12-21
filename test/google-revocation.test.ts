import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorList } from '../packages/contracts/connectors.ts';

async function fixture(t: TestContext, readable: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'halo-revocation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'app.sqlite'));
  const account = { providerId: 'google', accountKey: 'default' };
  try {
    store.connectors.saveAccountAndServices({
      ...account, subject: 'fixture', label: 'fixture@example.org', encryptedCredential: readable
        ? new ConnectorCredentials(dir).encrypt(JSON.stringify({
          accessToken: 'access', refreshToken: 'refresh', expiresAt: 1, refreshExpiresAt: null, scopes: [], clientId: 'fixture',
        }))
        : 'unreadable',
      metadata: {}, updatedAt: 1,
    }, ['gmail', 'calendar'].map(serviceId => ({
      ...account, serviceId, revision: randomUUID(), checkedAt: 1, message: '', state: {},
    })));
  } finally { store.close(); }
  const config = readConfig({
    HALO_DEMO: '1', HALO_DATA_DIR: dir, HALO_WORKSPACE_DIR: join(dir, 'workspace'),
  });
  let server = await createServer(config);
  t.after(() => server.close());
  const list = async () => connectorList.parse((await server.inject('/api/connectors')).json())
    .filter(item => ['gmail', 'calendar'].includes(item.id));
  const revoke = () => server.inject({
    method: 'DELETE', url: '/api/connectors/providers/google',
    headers: { 'x-halo-request': '1', host: '127.0.0.1:8788' },
  });
  const restart = async () => {
    await server.close();
    server = await createServer(config);
  };
  return { list, revoke, restart };
}

test('local Google cleanup cannot report a remote revocation, even on retry', async (t) => {
  const { list, revoke } = await fixture(t, false);
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  assert.equal((await list()).filter(item => item.connection.status !== 'disconnected').length, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await revoke();
    assert.equal(result.statusCode, 410);
    assert.match(result.json().error, /本地.*Google 账号设置/);
    assert.deepEqual((await list()).map(item => item.connection.status), ['disconnected', 'disconnected']);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('Google revocation remains retryable after a provider failure and restart', async (t) => {
  const { list, revoke, restart } = await fixture(t, true);
  let status = 503;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('', { status }));
  assert.ok((await list()).every(item => !item.revocationPending));
  assert.equal((await revoke()).statusCode, 502);
  const pending = await list();
  assert.equal(pending.length, 2);
  assert.ok(pending.every(item => item.connection.status === 'disconnected' && item.revocationPending));
  await restart();
  assert.deepEqual(await list(), pending);
  assert.equal(fetch.mock.callCount(), 1);
  status = 200;
  const response = await revoke();
  assert.equal(response.statusCode, 200);
  assert.ok(connectorList.parse(response.json()).every(item => !item.revocationPending));
  assert.ok((await list()).every(item => item.connection.status === 'disconnected' && !item.revocationPending));
  assert.equal(fetch.mock.callCount(), 2);
});
