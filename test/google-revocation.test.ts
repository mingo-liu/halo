import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorList } from '../packages/contracts/connectors.ts';

test('local Google cleanup cannot report a remote revocation, even on retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-revocation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'app.sqlite'));
  const account = { providerId: 'google', accountKey: 'default' };
  try {
    store.connectors.saveAccountAndServices({
      ...account, subject: 'fixture', label: 'fixture@example.org', encryptedCredential: 'unreadable',
      metadata: {}, updatedAt: 1,
    }, ['gmail', 'calendar'].map(serviceId => ({
      ...account, serviceId, revision: randomUUID(), checkedAt: 1, message: '', state: {},
    })));
  } finally { store.close(); }
  const server = await createServer(readConfig({
    HALO_DEMO: '1', HALO_DATA_DIR: dir, HALO_WORKSPACE_DIR: join(dir, 'workspace'),
  }));
  t.after(() => server.close());
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const list = async () => connectorList.parse((await server.inject('/api/connectors')).json())
    .filter(item => ['gmail', 'calendar'].includes(item.id));
  assert.equal((await list()).filter(item => item.connection.status !== 'disconnected').length, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await server.inject({
      method: 'DELETE', url: '/api/connectors/providers/google',
      headers: { 'x-halo-request': '1', host: '127.0.0.1:8788' },
    });
    assert.equal(result.statusCode, 410);
    assert.match(result.json().error, /本地.*Google 账号设置/);
    assert.deepEqual((await list()).map(item => item.connection.status), ['disconnected', 'disconnected']);
  }
  assert.equal(fetch.mock.callCount(), 0);
});
