import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { HttpError } from '../apps/server/errors.ts';
import { Store } from '../apps/server/storage/store.ts';

test('tool errors leave health intact and only an explicit check clears a service error', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-health-'));
  const store = new Store(':memory:');
  const manager = new ConnectorManager(store, directory);
  t.after(async () => {
    await manager.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  let status = 200;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'fixture' }, { status }));
  await manager.connectWithToken('github', { token: 'ghp_fixture' });
  const initial = store.connectors.getService('github');
  for (const code of [400, 403, 404, 409, 429, 502]) {
    await assert.rejects(manager.withAccessToken('github', async () => { throw new HttpError(code, 'tool'); }));
    assert.deepEqual(store.connectors.getService('github'), initial);
  }
  for (const code of [401, 503]) {
    await assert.rejects(manager.withAccessToken('github', async () => { throw new HttpError(code, 'service'); }));
    assert.equal(manager.view('github').connection.status, 'error');
    await manager.withAccessToken('github', async () => true);
    assert.equal(manager.view('github').connection.status, 'error');
    assert.equal((await manager.check('github')).connection.status, 'connected');
  }
  status = 404;
  await assert.rejects(manager.check('github'));
  assert.equal(manager.view('github').connection.status, 'error');
});
