import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { GitHubOAuth } from '../apps/server/connectors/auth/github-oauth.ts';
import { GitHubRegistration } from '../apps/server/connectors/auth/github-registration.ts';
import { feishuApiRequest, githubApiRequest } from '../apps/server/connectors/servers/helpers.ts';
import { acquireDataLock } from '../apps/server/storage/data-lock.ts';
import { deletePiHistory } from '../apps/server/storage/pi-history.ts';

test('data locks are private and repeated release cannot unlock a new owner', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '.halo-lock');
  const release = acquireDataLock(dir);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  release();
  await chmod(path, 0o644);
  const next = acquireDataLock(dir);
  t.after(next);
  release();
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.throws(() => acquireDataLock(dir), /already in use/);
});

test('empty Pi cleanup never opens a file and unknown schema versions refuse deletion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-pi-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'pi.sqlite');
  deletePiHistory(path, []);
  assert.deepEqual(await readdir(dir), []);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec('CREATE TABLE durable_schema(singleton INTEGER, version INTEGER); INSERT INTO durable_schema VALUES (1, 99)');
  assert.throws(() => deletePiHistory(path, [1]), /Unsupported Pi Durable schema/);
  db.exec('BEGIN IMMEDIATE; ROLLBACK');
});

test('GitHub API, token and registration responses preserve HTTP 429', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('slow down', { status: 429 }));
  const oauth = new GitHubOAuth({ clientId: 'fixture', clientSecret: 'fixture', callbackUrl: 'https://halo.example/api/connectors/github/oauth/callback' });
  await assert.rejects(githubApiRequest('/user', 'fixture', z.unknown()), { statusCode: 429 });
  await assert.rejects(oauth.exchange({}), { statusCode: 429 });
  const registration = new GitHubRegistration('https://halo.example');
  const { url, cookie } = registration.begin(1);
  await assert.rejects(registration.complete({ state: new URL(url).searchParams.get('state'), code: 'fixture' }, cookie), { statusCode: 429 });
});

test('Feishu maps malformed, empty and provider errors consistently', async (t) => {
  let status = 200;
  let body = '';
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status }));
  const request = () => feishuApiRequest('/fixture', 'fixture', z.unknown());
  for (status of [400, 401, 403, 404, 429, 500]) {
    for (body of ['', '{}', '{"code":0}', '{"code":1}']) {
      await assert.rejects(request(), { statusCode: status === 500 ? 502 : status });
    }
  }
  status = 200;
  for (const [code, statusCode] of [[99991663, 401], [99991672, 403], [99991400, 429]] as const) {
    body = JSON.stringify({ code });
    await assert.rejects(request(), { statusCode });
  }
});
