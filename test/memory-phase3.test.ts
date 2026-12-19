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
  renderManagedBlock,
  topicTemplate,
} from '../apps/server/agent/workspace-memory.ts';
import { normalizedMemoryHash } from '../apps/server/storage/memory-store.ts';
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

test('pre-write 409 conflict marks batch failed instead of uncertain and does not quarantine memory files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-prewrite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());
  const service = new MemoryMutationService(dir, store);

  const initial = readWorkspaceFile(dir, 'MEMORY.md');
  const initialVersion = contentHash(initial);

  // Intercept createPendingBatch to simulate a concurrent external edit right before writeFileAtomically runs.
  const originalCreate = store.memory.createPendingBatch.bind(store.memory);
  let injected = false;
  store.memory.createPendingBatch = (input) => {
    originalCreate(input);
    if (!injected) {
      injected = true;
      writeFileSync(join(dir, 'MEMORY.md'), `${initial}\n<!-- concurrent external edit -->\n`);
    }
  };
  try {
    assert.throws(
      () => service.replaceMemoryFileFromUi({
        filePath: 'MEMORY.md',
        content: `${initial}\n- [ ] UI edit\n`,
        version: initialVersion,
      }),
      /文件已有新版本/,
    );
  } finally {
    store.memory.createPendingBatch = originalCreate;
  }

  assert.deepEqual(service.listUncertainBatches(), []);
  assert.equal(store.memory.uncertainFilePaths().size, 0);
});

test('resolveUncertainBatch restores a corrupt or oversized file and cleans up associated memory_writes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());
  const service = new MemoryMutationService(dir, store);

  const beforeHot = readWorkspaceFile(dir, 'MEMORY.md');
  const afterHot = `${beforeHot}\nAfter hot content\n`;
  const run = store.createRun({ prompt: 'test', requestKey: randomUUID(), trigger: 'manual' });
  const taskId = 4242;
  const batchId = randomUUID();
  store.prepareMemoryWrite({
    taskId,
    runId: run.id,
    entryId: 'm-corrupt-1',
    filePath: 'MEMORY.md',
    beforeHash: contentHash(beforeHot),
    afterHash: contentHash(afterHot),
    contentHash: contentHash('After hot content'),
    result: 'ok',
    action: 'remember',
    state: 'pending',
  });
  store.memory.createPendingBatch({
    id: batchId,
    operationKey: `corrupt-test:${batchId}`,
    plan: JSON.stringify({ kind: 'entry_change', taskId, runId: run.id, summary: 'Corrupt write', revisions: [] }),
    source: 'tool',
    files: [{
      filePath: 'MEMORY.md',
      beforeExists: true,
      afterExists: true,
      beforeHash: contentHash(beforeHot),
      afterHash: contentHash(afterHot),
      beforeContent: beforeHot,
      afterContent: afterHot,
    }],
  });
  // Corrupt MEMORY.md with invalid UTF-8 bytes so readMemoryFileState throws.
  writeFileSync(join(dir, 'MEMORY.md'), Buffer.from([0xff, 0xfe, 0xfd]));

  const uncertain = service.listUncertainBatches();
  assert.equal(uncertain.length, 1);
  assert.equal(uncertain[0]?.files[0]?.currentHash, null);
  assert.equal(uncertain[0]?.files[0]?.currentExists, false);
  assert.equal(store.getMemoryWrite(taskId)?.state, 'uncertain');

  const expectedFiles = uncertain[0]!.files.map(({ filePath, currentExists, currentHash }) =>
    ({ filePath, currentExists, currentHash }));
  const resolved = service.resolveUncertainBatch(batchId, 'restore_before', expectedFiles);
  assert.equal(resolved.resolved, true);
  assert.deepEqual(service.listUncertainBatches(), []);
  assert.equal(readWorkspaceFile(dir, 'MEMORY.md'), beforeHot);
  assert.equal(store.getMemoryWrite(taskId), undefined);
});

test('revertBatch writes files in reverse order of the original batch to preserve zero-data-loss invariant', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-revert-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());
  const service = new MemoryMutationService(dir, store);

  const beforeHot = readWorkspaceFile(dir, 'MEMORY.md');
  const added = service.applyEntryChange({
    operationKey: 'seed-1',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: contentHash(beforeHot),
    change: { action: 'remember', text: 'Archive me' },
  });
  const entryMeta = store.memory.getEntryMeta(added.entryId)!;
  const hotWithEntry = readWorkspaceFile(dir, 'MEMORY.md');
  const entryBlock = hotWithEntry.slice(beforeHot.length).trim();
  const archiveAfter = `${topicTemplate('archive')}\n${entryBlock}\n`;

  // Original multi-file batch writes archive.md FIRST, then MEMORY.md SECOND.
  const applied = service.applyMultiFileBatch({
    operationKey: `consolidate-order:${randomUUID()}`,
    source: 'consolidation',
    summary: 'Archive entry',
    files: [
      {
        filePath: 'memories/archive.md',
        expectedVersion: contentHash(''),
        afterExists: true,
        afterContent: archiveAfter,
        beforeMetadata: [],
        afterMetadata: [{ ...entryMeta, filePath: 'memories/archive.md' }],
        action: 'consolidate',
      },
      {
        filePath: 'MEMORY.md',
        expectedVersion: contentHash(hotWithEntry),
        afterExists: true,
        afterContent: beforeHot,
        beforeMetadata: [entryMeta],
        afterMetadata: [],
        action: 'consolidate',
      },
    ],
  });

  const reverted = service.revertBatch(applied.batchId);
  const revertBatchFiles = store.memory.getBatchFiles(reverted.batchId);
  assert.deepEqual(
    revertBatchFiles.map((file) => file.filePath),
    ['MEMORY.md', 'memories/archive.md'],
  );
  assert.equal(readWorkspaceFile(dir, 'MEMORY.md'), hotWithEntry);
  assert.equal(readWorkspaceFile(dir, 'memories/archive.md'), '');
});

test('consolidate precomputes entry scores once per candidate and preserves duplicate and demotion sort order', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p3-score-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const mutation = new MemoryMutationService(dir, store);
  let version = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));

  const addDetail = (operationKey: string, text: string) => {
    const res = mutation.applyEntryChange({
      operationKey,
      source: 'auto_distill',
      origin: 'auto_distill',
      runId: null,
      threadId: null,
      category: 'detail',
      version,
      change: { action: 'remember', text },
    });
    version = res.version;
    return res.entryId;
  };

  const setUpdatedAt = (entryId: string, updatedAt: number) => {
    const meta = store.memory.getEntryMeta(entryId)!;
    store.memory.upsertEntryMeta({ ...meta, updatedAt });
  };

  const addEvidenceRuns = (entryId: string, runCount: number) => {
    for (let r = 0; r < runCount; r += 1) {
      store.memory.addEvidence({
        entryId,
        sourceThreadId: 'main',
        sourceRunId: `run-${entryId}-${r}`,
        sourceInputId: r + 1,
        spanStart: 0,
        spanEnd: 5,
        spanHash: contentHash(`quote-${r}`),
      });
    }
  };

  // Duplicate group: same normalized text (e.g. from external edit/restore), different rank and updatedAt.
  // dupHighNew (rank 3, updatedAt 4000) should win over dupHighOld (rank 3, updatedAt 2000) and dupLow (rank 2, updatedAt 5000).
  const dupLow = 'dup-low-entry';
  const dupHighOld = 'dup-high-old-entry';
  const dupHighNew = 'dup-high-new-entry';
  const dupSpecs = [
    { id: dupLow, text: 'Prefers dark mode in editor', updatedAt: 5000, runs: 1 },
    { id: dupHighOld, text: 'Prefers  dark mode in editor', updatedAt: 2000, runs: 2 },
    { id: dupHighNew, text: 'Prefers dark   mode in editor', updatedAt: 4000, runs: 2 },
  ];
  const dupBlocks = dupSpecs.map(({ id, text }) => renderManagedBlock(id, text)).join('\n\n');
  writeFileSync(join(dir, 'MEMORY.md'), `${readWorkspaceFile(dir, 'MEMORY.md').trimEnd()}\n\n${dupBlocks}\n`);
  version = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));
  for (const spec of dupSpecs) {
    store.memory.upsertEntryMeta({
      entryId: spec.id,
      filePath: 'MEMORY.md',
      origin: 'auto_distill',
      normalizedHash: normalizedMemoryHash(spec.text),
      rawHash: contentHash(spec.text),
      category: 'detail',
      updatedAt: spec.updatedAt,
    });
    addEvidenceRuns(spec.id, spec.runs);
  }

  // Demotion candidates: 6 rank-3 entries with older updatedAt, plus 14 rank-2 entries with descending updatedAt.
  const highRankIds: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const id = addDetail(`high-${i}`, `High rank detail #${i}: ${'h'.repeat(420)}`);
    setUpdatedAt(id, 1000 + i);
    addEvidenceRuns(id, 2);
    highRankIds.push(id);
  }
  const lowRankEntries: { id: string; updatedAt: number }[] = [];
  for (let i = 0; i < 14; i += 1) {
    const id = addDetail(`low-${i}`, `Low rank detail #${i}: ${'l'.repeat(420)}`);
    const updatedAt = 3013 - i;
    setUpdatedAt(id, updatedAt);
    addEvidenceRuns(id, 1);
    lowRankEntries.push({ id, updatedAt });
  }
  assert.ok(Buffer.byteLength(readWorkspaceFile(dir, 'MEMORY.md')) > 8 * 1024);

  // Spy on countDistinctEvidenceRuns to verify O(N) queries (at most once per entry, never inside comparator).
  const originalCount = store.memory.countDistinctEvidenceRuns.bind(store.memory);
  const callsByEntryId = new Map<string, number>();
  let totalCalls = 0;
  store.memory.countDistinctEvidenceRuns = (entryId: string) => {
    totalCalls += 1;
    callsByEntryId.set(entryId, (callsByEntryId.get(entryId) ?? 0) + 1);
    return originalCount(entryId);
  };

  let result;
  try {
    const distiller = new MemoryDistiller(dir, store);
    result = distiller.consolidate({ force: true });
  } finally {
    store.memory.countDistinctEvidenceRuns = originalCount;
  }

  assert.equal(result.ran, true);
  assert.equal(result.mergedCount, 2);
  assert.ok(result.movedCount > 0);

  // Every queried entry must be scored at most once, and total queries must not exceed the 23 hot entries.
  assert.ok(totalCalls <= 23, `Expected <= 23 SQLite score queries, got ${totalCalls}`);
  for (const [entryId, count] of callsByEntryId) {
    assert.equal(count, 1, `Expected entry ${entryId} to be scored once, got ${count}`);
  }

  const hotAfter = readWorkspaceFile(dir, 'MEMORY.md');
  const archiveAfter = readWorkspaceFile(dir, 'memories/archive.md');

  // Duplicate winner (dupHighNew) is kept in MEMORY.md; losers are removed.
  assert.ok(hotAfter.includes(dupHighNew));
  assert.ok(!hotAfter.includes(dupLow));
  assert.ok(!hotAfter.includes(dupHighOld));

  // All rank-3 entries remain in MEMORY.md because enough rank-2 entries exist to drop below 8 KiB.
  for (const id of highRankIds) {
    assert.ok(hotAfter.includes(id), `Expected rank-3 entry ${id} to stay in MEMORY.md`);
    assert.ok(!archiveAfter.includes(id), `Expected rank-3 entry ${id} not to be archived`);
  }

  // Among rank-2 entries, the oldest updatedAt entries must be demoted first.
  const sortedLowByAge = [...lowRankEntries].sort((a, b) => a.updatedAt - b.updatedAt);
  for (let i = 0; i < sortedLowByAge.length; i += 1) {
    const { id } = sortedLowByAge[i]!;
    if (i < result.movedCount) {
      assert.ok(archiveAfter.includes(id), `Expected older rank-2 entry ${id} (idx ${i}) to be archived`);
      assert.ok(!hotAfter.includes(id), `Expected older rank-2 entry ${id} (idx ${i}) to be removed from MEMORY.md`);
    } else {
      assert.ok(hotAfter.includes(id), `Expected newer rank-2 entry ${id} (idx ${i}) to stay in MEMORY.md`);
      assert.ok(!archiveAfter.includes(id), `Expected newer rank-2 entry ${id} (idx ${i}) not to be archived`);
    }
  }
});
