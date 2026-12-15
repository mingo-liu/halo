import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  authorityRank,
  loadWorkspaceContext,
  contentHash,
  initializeWorkspace,
  MemoryMutationService,
  readWorkspaceFile,
  topicTemplate,
} from '../apps/server/agent/workspace-memory.ts';
import { MemoryDistiller } from '../apps/server/agent/memory-distiller.ts';
import { Store } from '../apps/server/storage/store.ts';
import { createServer } from '../apps/server/http.ts';
import { consolidationResult, uncertainBatchSummary } from '../packages/contracts/workspace.ts';

function finishManualRun(store: Store, threadId: string, prompt: string) {
  const run = store.createRun({ threadId, prompt, requestKey: randomUUID(), trigger: 'manual' });
  store.dispatchAttempt(store.createAttempt(run.id, 0), Math.floor(Math.random() * 1_000_000) + 1);
  assert.equal(store.finishRun(store.getRun(run.id)!, 'succeeded', null), true);
  const input = store.inputsForRun(run.id)[0]!;
  return { run: store.getRun(run.id)!, input };
}

test('evidence-backed auto-update updates eligible auto_distill entries while protecting manual and pinned entries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-autoupdate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const mutation = new MemoryMutationService(dir, store);
  const v0 = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));
  const autoEntry = mutation.applyEntryChange({
    operationKey: 'seed-auto',
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: null,
    threadId: null,
    version: v0,
    change: { action: 'remember', text: 'Uses Node 22 locally.' },
  });
  const pinnedAuto = mutation.applyEntryChange({
    operationKey: 'seed-pinned',
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: null,
    threadId: null,
    pinned: true,
    version: autoEntry.version,
    change: { action: 'remember', text: 'Pinned preference: Go.' },
  });
  const manualEntry = mutation.applyEntryChange({
    operationKey: 'seed-manual',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: pinnedAuto.version,
    change: { action: 'remember', text: 'Confirmed rule: keep answers short.' },
  });

  store.memory.setAutoDistillEnabled(true);
  const main = store.getMainThread();
  const { run, input } = finishManualRun(store, main.id, 'Upgraded to Node 24; writing a Python script today; long answer ok once.');

  const distiller = new MemoryDistiller(dir, store, undefined, false, {
    idleDebounceMs: 0,
    extractor: async () => JSON.stringify({
      actions: [
        { action: 'update_memory', id: autoEntry.entryId, text: 'Uses Node 24 locally.', runId: run.id, inputId: input.id, quote: 'Upgraded to Node 24' },
        { action: 'update_memory', id: pinnedAuto.entryId, text: 'Prefers Python.', runId: run.id, inputId: input.id, quote: 'writing a Python script today' },
        { action: 'update_memory', id: manualEntry.entryId, text: 'Prefers long answers.', runId: run.id, inputId: input.id, quote: 'long answer ok once' },
      ],
    }),
  });

  assert.equal(await distiller.tick(Date.now() + 600_000), true);
  const mem = readWorkspaceFile(dir, 'MEMORY.md');
  assert.match(mem, /Uses Node 24 locally/);
  assert.match(mem, /Pinned preference: Go/);
  assert.match(mem, /Confirmed rule: keep answers short/);
  assert.doesNotMatch(mem, /Prefers Python|Prefers long answers/);
  assert.equal(store.memory.countDistinctEvidenceRuns(autoEntry.entryId), 1);

  const next = finishManualRun(store, main.id, 'Upgraded to Node 25');
  const delayed = new MemoryDistiller(dir, store, undefined, false, {
    extractor: async () => {
      mutation.applyEntryChange({ operationKey: 'newer', source: 'auto_distill', origin: 'auto_distill',
        runId: null, threadId: null, version: contentHash(mem),
        change: { action: 'update_memory', id: autoEntry.entryId, text: 'Uses Node 26 locally.' } });
      return JSON.stringify({ actions: [{ action: 'update_memory', id: autoEntry.entryId, text: 'Uses Node 25 locally.',
        runId: next.run.id, inputId: next.input.id, quote: next.input.prompt }] });
    },
  });
  await delayed.tick(Date.now() + 600_000);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /Uses Node 26 locally/);
});

test('authority ranking, hot-to-cold demotion protecting pinned/zero-search hot entries, destination cap, and full batch undo', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-consolidate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  // Verify authority rank ordering
  assert.ok(authorityRank({ origin: 'auto_distill', explicitCorrection: true }, 1) > authorityRank({ origin: 'manual', explicitCorrection: false }, 0));
  assert.ok(authorityRank({ origin: 'explicit_tool', explicitCorrection: false }, 0) > authorityRank({ origin: 'auto_distill', explicitCorrection: false }, 3));
  assert.ok(authorityRank({ origin: 'auto_distill', explicitCorrection: false }, 2) > authorityRank({ origin: 'auto_distill', explicitCorrection: false }, 1));

  const mutation = new MemoryMutationService(dir, store);
  let version = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));

  // Add protected hot entries with accessCount === 0
  const pinnedHot = mutation.applyEntryChange({
    operationKey: 'p-hot-1',
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: null,
    threadId: null,
    pinned: true,
    category: 'detail',
    version,
    change: { action: 'remember', text: 'Pinned hot entry with zero searches.' },
  });
  version = pinnedHot.version;
  const prefHot = mutation.applyEntryChange({
    operationKey: 'p-hot-2',
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: null,
    threadId: null,
    category: 'preference',
    version,
    change: { action: 'remember', text: 'Core communication preference with zero searches.' },
  });
  version = prefHot.version;

  // Add enough unpinned auto_distill detail entries to push MEMORY.md over 8 KiB
  const demotableIds: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const res = mutation.applyEntryChange({
      operationKey: `detail-${i}`,
      source: 'auto_distill',
      origin: 'auto_distill',
      runId: null,
      threadId: null,
      category: 'detail',
      version,
      change: { action: 'remember', text: `Auto detail item #${i}: ${'d'.repeat(420)}` },
    });
    demotableIds.push(res.entryId);
    version = res.version;
  }
  assert.ok(Buffer.byteLength(readWorkspaceFile(dir, 'MEMORY.md')) > 8 * 1024);

  const distiller = new MemoryDistiller(dir, store);
  const result = distiller.consolidate({ force: true });
  assert.equal(result.ran, true);
  assert.ok(result.batchId);
  assert.ok(result.movedCount > 0);
  assert.equal(result.skippedFullDestination, false);

  const hotAfter = readWorkspaceFile(dir, 'MEMORY.md');
  const archiveAfter = readWorkspaceFile(dir, 'memories/archive.md');
  assert.match(hotAfter, /Pinned hot entry with zero searches/);
  assert.match(hotAfter, /Core communication preference with zero searches/);
  assert.ok(Buffer.byteLength(hotAfter) <= 8 * 1024);
  assert.match(archiveAfter, /Auto detail item #0/);

  mutation.syncIndex();
  for (const id of demotableIds) {
    const meta = store.memory.getEntryMeta(id);
    assert.equal(meta?.origin, 'auto_distill');
    assert.equal(meta?.filePath, archiveAfter.includes(id) ? 'memories/archive.md' : 'MEMORY.md');
  }

  // Full batch undo reverts BOTH MEMORY.md and memories/archive.md atomically
  mutation.revertBatch(result.batchId!);
  for (const id of demotableIds) assert.equal(store.memory.getEntryMeta(id)?.filePath, 'MEMORY.md');
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /Auto detail item #0/);
  assert.equal(readWorkspaceFile(dir, 'memories/archive.md'), '');

  // Destination capacity guard: fill archive.md near 32 KiB so not even one entry fits
  mkdirSync(join(dir, 'memories'), { recursive: true });
  writeFileSync(join(dir, 'memories', 'archive.md'), topicTemplate('archive') + '\n' + 'a'.repeat(32_500) + '\n');
  const fullResult = distiller.consolidate({ force: true });
  assert.equal(fullResult.skippedFullDestination, true);
  assert.equal(fullResult.movedCount, 0);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /Auto detail item #0/);
});

test('oversized hot memory does not prevent runtime startup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-hot-start-'));
  const config = { dataDir: join(dir, 'data'), workspaceDir: join(dir, 'workspace'),
    host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await createServer(config);
  await first.inject({ method: 'PUT', url: '/api/memory/settings', headers: { 'x-halo-request': '1' },
    payload: { autoDistillEnabled: true } });
  await first.close();
  writeFileSync(join(config.workspaceDir, 'MEMORY.md'), 'x'.repeat(32769));
  const app = await createServer(config);
  try { assert.equal((await app.inject({ url: '/health' })).statusCode, 200); }
  finally { await app.close(); }
});

test('interrupted multi-file batch recovers as uncertain, isolates paths, and resolves explicitly via HTTP API', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-crash-'));
  const workspaceDir = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  let app = await createServer({ dataDir, workspaceDir, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const headers = { 'x-halo-request': '1' };

  // Close server, simulate a mid-batch crash where archive.md was written but MEMORY.md was NOT yet updated
  await app.close();
  const store = new Store(join(dataDir, 'app.sqlite'));
  const beforeHot = readWorkspaceFile(workspaceDir, 'MEMORY.md');
  const afterHot = `${beforeHot}\nAfter hot content\n`;
  const afterArchive = `${topicTemplate('archive')}\nMoved entry\n`;
  const batchId = randomUUID();
  store.memory.createPendingBatch({
    id: batchId,
    operationKey: `crash-test:${batchId}`,
    plan: JSON.stringify({ kind: 'consolidate', summary: 'Interrupted consolidation', revisions: [] }),
    source: 'consolidation',
    files: [
      { filePath: 'memories/archive.md', beforeExists: false, afterExists: true, beforeHash: contentHash(''), afterHash: contentHash(afterArchive), beforeContent: '', afterContent: afterArchive },
      { filePath: 'MEMORY.md', beforeExists: true, afterExists: true, beforeHash: contentHash(beforeHot), afterHash: contentHash(afterHot), beforeContent: beforeHot, afterContent: afterHot },
    ],
  });
  mkdirSync(join(workspaceDir, 'memories'), { recursive: true });
  writeFileSync(join(workspaceDir, 'memories', 'archive.md'), afterArchive);
  // Intentionally do NOT write afterHot to MEMORY.md -> mixed state!
  store.close();

  // Reopen server: startup recovery must mark batch uncertain and isolate affected files
  app = await createServer({ dataDir, workspaceDir, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
  const uncertain = uncertainBatchSummary.array().parse((await app.inject({ url: '/api/memory/uncertain' })).json());
  assert.equal(uncertain.length, 1);
  assert.equal(uncertain[0]?.id, batchId);

  const observer = new Store(join(dataDir, 'app.sqlite'));
  try {
    const context = loadWorkspaceContext(workspaceDir, true, new MemoryMutationService(workspaceDir, observer));
    assert.equal(context.memory, '');
    assert.deepEqual(context.topics, []);
    assert.match(context.warnings.join(), /quarantined/);
  } finally { observer.close(); }

  // Writes to quarantined MEMORY.md must be rejected with 409 until resolved
  const blocked = await app.inject({
    method: 'PUT',
    url: '/api/workspace-files/MEMORY.md',
    headers,
    payload: { content: `${beforeHot}\nBlocked edit\n`, version: contentHash(beforeHot) },
  });
  assert.equal(blocked.statusCode, 409);

  const expectedFiles = uncertain[0]!.files.map(({ filePath, currentExists, currentHash }) =>
    ({ filePath, currentExists, currentHash }));
  const deletion = await app.inject({ method: 'DELETE', url: '/api/memory/topics/archive', headers,
    payload: { version: contentHash(afterArchive) } });
  assert.equal(deletion.statusCode, 409);
  writeFileSync(join(workspaceDir, 'MEMORY.md'), 'external edit');
  const stale = await app.inject({ method: 'POST', url: `/api/memory/uncertain/${batchId}/resolve`, headers,
    payload: { decision: 'restore_before', expectedFiles } });
  assert.equal(stale.statusCode, 409);
  assert.equal(readWorkspaceFile(workspaceDir, 'MEMORY.md'), 'external edit');
  assert.equal(readWorkspaceFile(workspaceDir, 'memories/archive.md'), afterArchive);
  writeFileSync(join(workspaceDir, 'MEMORY.md'), beforeHot);

  // Explicitly resolve by restoring before state
  const resolved = await app.inject({
    method: 'POST',
    url: `/api/memory/uncertain/${batchId}/resolve`,
    headers,
    payload: { decision: 'restore_before', expectedFiles },
  });
  assert.equal(resolved.statusCode, 200, resolved.body);
  assert.deepEqual(uncertainBatchSummary.array().parse((await app.inject({ url: '/api/memory/uncertain' })).json()), []);
  assert.equal(readWorkspaceFile(workspaceDir, 'memories/archive.md'), '');

  // Consolidate HTTP endpoint works cleanly once resolved
  const consolidated = consolidationResult.parse((await app.inject({ method: 'POST', url: '/api/memory/consolidate', headers })).json());
  assert.equal(consolidated.ran, true);
});
