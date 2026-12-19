import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { SandboxPolicy, sandboxSettings } from '../apps/server/agent/sandbox-policy.ts';
import { SrtExecutionEnv } from '../apps/server/agent/srt-execution-env.ts';

test('sandbox rejects loopback names and malformed domain labels', () => {
  for (const host of ['localhost', 'a.B.Localhost', '.example', 'a..example', '-a.example', 'a-.example', 'a'.repeat(64) + '.example', '127.1']) {
    assert.equal(sandboxSettings.safeParse({ full: { domains: [host + ':443'] } }).success, false, host);
  }
});

test('Full grants skip unavailable files and keep reads offline', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'halo-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const data = join(root, 'data');
  mkdirSync(workspace);
  mkdirSync(data);
  const file = join(root, 'file');
  writeFileSync(file, '');
  const domains = ['a-b.example:443'];
  const policy = new SandboxPolicy(sandboxSettings.parse({ full: { domains, writePaths: [file, join(root, 'missing')] } }), workspace, data);
  assert.deepEqual(policy.plan('read', {}).grant, { domains: [], writePaths: [] });
  assert.equal(policy.plan('bash', { command: 'true' }).grant.writePaths.length, 1);
  linkSync(file, join(root, 'alias'));
  assert.deepEqual(policy.plan('bash', { command: 'true' }).grant, { domains, writePaths: [] });
  assert.throws(() => policy.plan('bash', { command: 'true', sandbox: { writePaths: [file] } }));
});

test('literal workspace grants protect memory under paths with brackets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'halo-[policy]-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'MEMORY.md'), 'private');
  const env = new SrtExecutionEnv(workspace, workspace, root);
  t.after(() => env.cleanup());
  assert.ok((await env.writeFile('ok', 'ok', BACKGROUND_CONTEXT)).ok);
  assert.equal((await env.readTextFile('MEMORY.md', BACKGROUND_CONTEXT)).ok, false);
});
