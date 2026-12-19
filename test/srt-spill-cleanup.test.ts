import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { SrtExecutionEnv } from '../apps/server/agent/srt-execution-env.ts';

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

test('cleanupStaleSpills removes aged spill directories without policy.json and returns count', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'halo-spill-test-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const now = 1_700_000_000_000;
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  const oldTime = new Date(now - maxAgeMs - 60_000);

  const agedA = join(baseDir, 'halo-srt-old-a');
  const agedATmp = join(agedA, 'tmp');
  await mkdir(agedATmp, { recursive: true });
  await writeFile(join(agedATmp, 'output.log'), 'large output');
  await utimes(agedATmp, oldTime, oldTime);
  await utimes(agedA, oldTime, oldTime);

  const agedB = join(baseDir, 'halo-srt-old-b');
  await mkdir(agedB, { recursive: true });
  await utimes(agedB, oldTime, oldTime);

  const removed = await SrtExecutionEnv.cleanupStaleSpills({ baseDir, maxAgeMs, now });
  assert.equal(removed, 2);
  assert.equal(await exists(agedA), false);
  assert.equal(await exists(agedB), false);
});

test('cleanupStaleSpills preserves recent spill directories', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'halo-spill-test-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const now = 1_700_000_000_000;
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  const oldTime = new Date(now - maxAgeMs - 60_000);
  const recentTime = new Date(now - maxAgeMs + 60_000);

  const recentDir = join(baseDir, 'halo-srt-recent');
  const recentTmp = join(recentDir, 'tmp');
  await mkdir(recentTmp, { recursive: true });
  await utimes(recentTmp, recentTime, recentTime);
  await utimes(recentDir, recentTime, recentTime);

  // Parent directory is aged, but tmp subdirectory has recent activity.
  const recentTmpOnly = join(baseDir, 'halo-srt-recent-tmp');
  const recentTmpSub = join(recentTmpOnly, 'tmp');
  await mkdir(recentTmpSub, { recursive: true });
  await utimes(recentTmpOnly, oldTime, oldTime);
  await utimes(recentTmpSub, recentTime, recentTime);

  const removed = await SrtExecutionEnv.cleanupStaleSpills({ baseDir, maxAgeMs, now });
  assert.equal(removed, 0);
  assert.equal(await exists(recentDir), true);
  assert.equal(await exists(recentTmpOnly), true);
});

test('cleanupStaleSpills expires crashed sessions only after policy.json also ages', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'halo-spill-test-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const now = 1_700_000_000_000;
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  const oldTime = new Date(now - maxAgeMs - 60_000);

  const activeSession = join(baseDir, 'halo-srt-active');
  const activeTmp = join(activeSession, 'tmp');
  await mkdir(activeTmp, { recursive: true });
  await writeFile(join(activeSession, 'policy.json'), '{}');
  await utimes(activeTmp, oldTime, oldTime);
  await utimes(activeSession, oldTime, oldTime);

  const removed = await SrtExecutionEnv.cleanupStaleSpills({ baseDir, maxAgeMs, now });
  assert.equal(removed, 0);
  assert.equal(await exists(activeSession), true);
  await utimes(join(activeSession, 'policy.json'), oldTime, oldTime);
  assert.equal(await SrtExecutionEnv.cleanupStaleSpills({ baseDir, maxAgeMs, now }), 1);
  assert.equal(await exists(activeSession), false);
});

test('cleanupStaleSpills ignores non-halo-srt entries, regular files, symlinks, and missing baseDir', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'halo-spill-test-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const now = 1_700_000_000_000;
  const maxAgeMs = 7 * 24 * 60 * 60 * 1000;
  const oldTime = new Date(now - maxAgeMs - 60_000);

  const otherDir = join(baseDir, 'other-temp-dir');
  await mkdir(otherDir, { recursive: true });
  await utimes(otherDir, oldTime, oldTime);

  const otherFile = join(baseDir, 'other-file.txt');
  await writeFile(otherFile, 'keep');
  await utimes(otherFile, oldTime, oldTime);

  const prefixedFile = join(baseDir, 'halo-srt-file');
  await writeFile(prefixedFile, 'keep');
  await utimes(prefixedFile, oldTime, oldTime);

  const symlinkTarget = join(baseDir, 'target-dir');
  await mkdir(symlinkTarget, { recursive: true });
  await utimes(symlinkTarget, oldTime, oldTime);

  const prefixedSymlink = join(baseDir, 'halo-srt-link');
  await symlink(symlinkTarget, prefixedSymlink);

  const removed = await SrtExecutionEnv.cleanupStaleSpills({ baseDir, maxAgeMs, now });
  assert.equal(removed, 0);
  assert.equal(await exists(otherDir), true);
  assert.equal(await exists(otherFile), true);
  assert.equal(await exists(prefixedFile), true);
  assert.equal(await exists(symlinkTarget), true);
  assert.equal(await exists(prefixedSymlink), true);

  const missingRemoved = await SrtExecutionEnv.cleanupStaleSpills({
    baseDir: join(baseDir, 'does-not-exist'),
    maxAgeMs,
    now,
  });
  assert.equal(missingRemoved, 0);
});

test('a failed sandbox open can be retried and absolute workspace aliases resolve consistently', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-reopen-'));
  const workspace = join(root, 'workspace');
  const alias = join(root, 'alias');
  const data = join(root, 'data');
  const env = new SrtExecutionEnv(alias, alias, data);
  t.after(async () => { await env.cleanup(); await rm(root, { recursive: true, force: true }); });
  await mkdir(workspace);
  await symlink(workspace, alias);
  const path = join(alias, 'sample.txt');
  assert.equal((await env.exists(path, BACKGROUND_CONTEXT)).ok, false);
  await mkdir(data);
  assert.equal((await env.writeFile(path, 'test', BACKGROUND_CONTEXT)).ok, true);
  assert.equal((await env.fileInfo(path, BACKGROUND_CONTEXT)).ok, true);
  const read = await env.readTextFile(path, BACKGROUND_CONTEXT);
  assert.ok(read.ok);
  assert.equal(read.value, 'test');
  const reader = await env.openBinaryReader(path, undefined, BACKGROUND_CONTEXT);
  assert.ok(reader.ok);
  await reader.value.close(BACKGROUND_CONTEXT);
});
