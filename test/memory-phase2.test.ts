import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  initializeWorkspace,
  MemoryMutationService,
  readWorkspaceFile,
} from '../apps/server/agent/workspace-memory.ts';
import { MemoryDistiller } from '../apps/server/agent/memory-distiller.ts';
import { Store } from '../apps/server/storage/store.ts';
import { createServer } from '../apps/server/http.ts';
import { memoryDistillJobSummary, memorySettings } from '../packages/contracts/workspace.ts';

function finishManualRun(store: Store, threadId: string, prompt: string) {
  const run = store.createRun({ threadId, prompt, requestKey: randomUUID(), trigger: 'manual' });
  store.dispatchAttempt(store.createAttempt(run.id, 0), Math.floor(Math.random() * 1_000_000) + 1);
  const current = store.getRun(run.id)!;
  assert.equal(store.finishRun(current, 'succeeded', null), true);
  const input = store.inputsForRun(run.id)[0]!;
  return { run: store.getRun(run.id)!, input };
}

test('opt-in default off, no historical backfill, concurrent arrivals never lost, and zero re-distillation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const main = store.getMainThread();
  assert.equal(store.memory.getSettings().autoDistillEnabled, false);

  // Historical run before enabling must NOT enqueue or backfill
  finishManualRun(store, main.id, 'Before opt-in: I use Rust.');
  assert.equal(store.memory.getDistillQueueItem(main.id), undefined);

  // Enable auto-distill
  store.memory.setAutoDistillEnabled(true);
  const runA = finishManualRun(store, main.id, 'I prefer TypeScript and pnpm for all projects.');
  assert.ok(store.memory.getDistillQueueItem(main.id));

  let calls = 0;
  let runB: ReturnType<typeof finishManualRun> | undefined;
  const distiller = new MemoryDistiller(dir, store, undefined, false, {
    idleDebounceMs: 0,
    maxWaitMs: 0,
    extractor: async ({ turns }) => {
      calls += 1;
      if (calls === 1) {
        // Simulate concurrent run B completing while run A is in-flight!
        runB = finishManualRun(store, main.id, 'I live in Singapore.');
        const input = turns[0]!.inputs[0]!;
        return JSON.stringify({
          actions: [{
            action: 'remember',
            text: 'Prefers TypeScript and pnpm.',
            topic: 'work',
            category: 'preference',
            runId: turns[0]!.runId,
            inputId: input.id,
            quote: 'prefer TypeScript and pnpm',
          }],
        });
      }
      const input = turns[0]!.inputs[0]!;
      return JSON.stringify({
        actions: [{
          action: 'remember',
          text: 'Lives in Singapore.',
          category: 'core',
          runId: turns[0]!.runId,
          inputId: input.id,
          quote: 'live in Singapore',
        }],
      });
    },
  });

  // First tick processes run A; run B arrived concurrently so queue must remain!
  assert.equal(await distiller.tick(Date.now() + 600_000), true);
  assert.ok(runB);
  assert.match(readWorkspaceFile(dir, 'memories/work.md'), /Prefers TypeScript and pnpm/);
  assert.ok(store.memory.getDistillQueueItem(main.id), 'Queue must retain concurrent run B');

  // Second tick processes ONLY run B incrementally
  assert.equal(await distiller.tick(Date.now() + 1_200_000), true);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /Lives in Singapore/);
  assert.equal(store.memory.getDistillQueueItem(main.id), undefined);
  assert.equal(calls, 2);

  // Third tick does nothing (zero re-distillation of unchanged thread)
  assert.equal(await distiller.tick(Date.now() + 1_800_000), false);
  assert.equal(calls, 2);
  assert.ok(runA.run.id);
});

test('references exclude pre-consent and later batches and reset across opt-ins', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-reference-'));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const thread = store.getMainThread().id;
  finishManualRun(store, thread, 'old');
  store.memory.setAutoDistillEnabled(true);
  const seen: string[][] = [];
  const worker = new MemoryDistiller(dir, store, undefined, false, {
    maxRunsPerBatch: 1,
    extractor: async ({ referenceTurns }) => {
      seen.push(referenceTurns.flatMap((turn) => turn.inputs.map((input) => input.prompt)));
      return '{"actions":[]}';
    },
  });
  for (const prompt of ['first', 'second']) finishManualRun(store, thread, prompt);
  await worker.tick(Date.now() + 600_000);
  store.memory.pruneRetention();
  await worker.tick(Date.now() + 600_000);
  store.memory.setAutoDistillEnabled(false);
  store.memory.setAutoDistillEnabled(true);
  finishManualRun(store, thread, 'third');
  await worker.tick(Date.now() + 600_000);
  assert.deepEqual(seen, [[], ['first'], []]);
});

test('mid-plan restart resumes without re-calling model and prevents duplicate writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  store.memory.setAutoDistillEnabled(true);
  const chat = store.createThread('Resume test');
  const { run, input } = finishManualRun(store, chat.id, 'My database is Postgres 16 and my editor is Neovim.');

  // Pre-seed a planned job as if crash occurred right after persisting plan and applying action 0
  const queue = store.memory.getDistillQueueItem(chat.id)!;
  const job = store.memory.createDistillJob({
    id: randomUUID(),
    threadId: chat.id,
    generation: queue.generation,
    fromSeq: 0,
    targetSeq: queue.targetSeq,
  });
  const frozen = [
    {
      action: 'remember' as const,
      operationKey: `distill:${job.id}:0`,
      text: 'Uses Postgres 16.',
      category: 'detail' as const,
      sourceThreadId: chat.id,
      sourceRunId: run.id,
      sourceInputId: input.id,
      spans: [{ spanStart: 15, spanEnd: 26, spanHash: 'h1' }],
    },
    {
      action: 'remember' as const,
      operationKey: `distill:${job.id}:1`,
      text: 'Uses Neovim editor.',
      category: 'preference' as const,
      sourceThreadId: chat.id,
      sourceRunId: run.id,
      sourceInputId: input.id,
      spans: [{ spanStart: 44, spanEnd: 50, spanHash: 'h2' }],
    },
  ];
  store.memory.saveDistillJobPlan(job.id, JSON.stringify(frozen));

  // Simulate action 0 already applied before crash
  const mutation = new MemoryMutationService(dir, store);
  const v0 = readWorkspaceFile(dir, 'MEMORY.md');
  const first = mutation.applyEntryChange({
    operationKey: frozen[0]!.operationKey,
    evidence: frozen[0]!.spans.map((span) => ({ ...span, sourceThreadId: chat.id, sourceRunId: run.id, sourceInputId: input.id })),
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: run.id,
    threadId: chat.id,
    version: store.memory.getIndexedFile('MEMORY.md')?.contentHash ?? (await import('../apps/server/agent/workspace-memory.ts')).contentHash(v0),
    change: { action: 'remember', text: frozen[0]!.text },
  });
  assert.ok(first.entryId);
  // A current journal includes its evidence in the same transaction as the entry.
  assert.equal(store.memory.listEvidence(first.entryId).length, 1);

  let extractorCalls = 0;
  const distiller = new MemoryDistiller(dir, store, undefined, false, {
    idleDebounceMs: 0,
    extractor: async () => {
      extractorCalls += 1;
      throw new Error('Should not re-call model when resuming a planned job');
    },
  });

  assert.equal(await distiller.tick(Date.now() + 600_000), true);
  assert.equal(extractorCalls, 0);
  const finalMem = readWorkspaceFile(dir, 'MEMORY.md');
  assert.equal((finalMem.match(/Uses Postgres 16/g) ?? []).length, 1);
  assert.equal((finalMem.match(/Uses Neovim editor/g) ?? []).length, 1);
  assert.equal(store.memory.getDistillJob(job.id)?.state, 'completed');
});

test('disable or thread delete during inference prevents late writes; forged evidence, secrets, and deletes rejected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  store.memory.setAutoDistillEnabled(true);
  const chat = store.createThread('Delete during inference');
  finishManualRun(store, chat.id, 'My favorite fruit is mango.');

  const distiller = new MemoryDistiller(dir, store, undefined, false, {
    idleDebounceMs: 0,
    extractor: async ({ turns }) => {
      // Simulate user disabling auto-distill while model call is in flight
      store.memory.setAutoDistillEnabled(false);
      return JSON.stringify({
        actions: [{
          action: 'remember',
          text: 'Favorite fruit is mango.',
          runId: turns[0]!.runId,
          inputId: turns[0]!.inputs[0]!.id,
          quote: 'favorite fruit is mango',
        }],
      });
    },
  });

  await distiller.tick(Date.now() + 600_000);
  assert.doesNotMatch(readWorkspaceFile(dir, 'MEMORY.md'), /mango/);

  // Re-enable -> fresh generation; test forged quote, secret rejection, forbidden delete, and independent facts in one input
  store.memory.setAutoDistillEnabled(true);
  const chat2 = store.createThread('Validation test');
  const { run, input } = finishManualRun(store, chat2.id, '我住在上海，平时主要使用 Go 开发，密码是 sk-1234567890abcdef123456。');

  const distiller2 = new MemoryDistiller(dir, store, undefined, false, {
    idleDebounceMs: 0,
    extractor: async () => JSON.stringify({
      actions: [
        { action: 'remember', text: '住在上海。', runId: run.id, inputId: input.id, quote: '我住在上海' },
        { action: 'remember', text: '主要使用 Go 开发。', runId: run.id, inputId: input.id, quote: '平时主要使用 Go 开发' },
        { action: 'remember', text: 'Forged fact.', runId: run.id, inputId: input.id, quote: 'quote not in prompt' },
        { action: 'remember', text: 'Key sk-1234567890abcdef123456', runId: run.id, inputId: input.id, quote: 'sk-1234567890abcdef123456' },
        { action: 'forget_memory', text: 'attempt delete', runId: run.id, inputId: input.id, quote: '我住在上海' },
      ],
    }),
  });

  assert.equal(await distiller2.tick(Date.now() + 600_000), true);
  const mem = readWorkspaceFile(dir, 'MEMORY.md');
  assert.match(mem, /住在上海/);
  assert.match(mem, /主要使用 Go 开发/);
  assert.doesNotMatch(mem, /Forged fact|sk-1234567890/);

  // Undo the Shanghai entry -> suppresses ONLY the Shanghai span, NOT the Go span in the same input
  const shanghaiRev = store.memory.listRevisions(10).find((rev) => rev.summary.includes('住在上海'))!;
  assert.ok(shanghaiRev);
  new MemoryMutationService(dir, store).revertRevision(shanghaiRev.id);
  assert.doesNotMatch(readWorkspaceFile(dir, 'MEMORY.md'), /住在上海/);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /主要使用 Go 开发/);
  // Overlapping span in same input is suppressed, disjoint Go span is NOT suppressed
  assert.equal(store.memory.isSpanSuppressed(chat2.id, run.id, input.id, 0, 5), true);
  assert.equal(store.memory.isSpanSuppressed(chat2.id, run.id, input.id, 6, 18), false);
});

test('retry enforces the full request budget and skip preserves newer work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-budget-'));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.memory.setAutoDistillEnabled(true);
  const id = store.getMainThread().id;
  finishManualRun(store, id, 'x'.repeat(5000));
  let calls = 0;
  const worker = new MemoryDistiller(dir, store, undefined, false, {
    maxInputTokens: 2000,
    readAssistantReply: async () => 'reply'.repeat(2000),
    extractor: async ({ turns }) => {
      calls++;
      assert.equal(turns[0]?.assistantReply, undefined);
      return '{"actions":[]}';
    },
  });
  await worker.tick(Date.now() + 600_000);
  const job = store.memory.getActiveDistillJob(id)!;
  store.memory.retryParkedDistillJob(job.id);
  await worker.tick(Date.now() + 600_000);
  assert.equal(calls, 0);
  assert.equal(store.memory.getDistillJob(job.id)?.state, 'parked');
  finishManualRun(store, id, 'Use compact output.');
  assert.ok(store.memory.skipParkedDistillJob(job.id));
  await worker.tick(Date.now() + 600_000);
  assert.equal(calls, 1);
  assert.equal(store.memory.getDistillQueueItem(id), undefined);
});

test('bounded backlog, parked job retries, and HTTP settings/jobs endpoints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-http-'));
  const workspaceDir = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const app = await createServer({ dataDir, workspaceDir, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const headers = { 'x-halo-request': '1' };

  const initial = memorySettings.parse((await app.inject({ url: '/api/memory/settings' })).json());
  assert.equal(initial.autoDistillEnabled, false);

  const enabled = memorySettings.parse((await app.inject({
    method: 'PUT',
    url: '/api/memory/settings',
    headers,
    payload: { autoDistillEnabled: true },
  })).json());
  assert.equal(enabled.autoDistillEnabled, true);
  assert.equal(enabled.generation, initial.generation + 1);

  assert.deepEqual(memoryDistillJobSummary.array().parse((await app.inject({ url: '/api/memory/distill/jobs' })).json()), []);

  // Verify parking after 3 failures & manual retry in place on standalone store/distiller
  const localDir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-park-'));
  t.after(() => rmSync(localDir, { recursive: true, force: true }));
  initializeWorkspace(localDir);
  const store = new Store(join(localDir, 'app.sqlite'));
  t.after(() => store.close());
  store.memory.setAutoDistillEnabled(true);
  const thread = store.createThread('Retry test');
  const { run, input } = finishManualRun(store, thread.id, 'Always use UTC timestamps.');

  let attemptCount = 0;
  const distiller = new MemoryDistiller(localDir, store, undefined, false, {
    idleDebounceMs: 0,
    retryBaseMs: 0,
    maxRetries: 3,
    extractor: async () => {
      attemptCount += 1;
      if (attemptCount <= 3) throw new Error('Simulated provider 503');
      return JSON.stringify({
        actions: [{
          action: 'remember',
          text: 'Always use UTC timestamps.',
          runId: run.id,
          inputId: input.id,
          quote: 'Always use UTC timestamps',
        }],
      });
    },
  });

  await distiller.tick(Date.now() + 600_000);
  await distiller.tick(Date.now() + 600_000);
  await distiller.tick(Date.now() + 600_000);
  const parked = store.memory.getActiveDistillJob(thread.id);
  assert.equal(parked?.state, 'parked');
  assert.equal(store.memory.getDistillQueueItem(thread.id)?.reason, 'parked');

  // Parked job is skipped by tick until manually retried
  assert.equal(await distiller.tick(Date.now() + 900_000), false);
  store.memory.retryParkedDistillJob(parked!.id);
  assert.equal(await distiller.tick(Date.now() + 900_000), true);
  assert.match(readWorkspaceFile(localDir, 'MEMORY.md'), /Always use UTC timestamps/);
  assert.equal(store.memory.getDistillJob(parked!.id)?.state, 'completed');
});

test('MemoryDistiller pause drains in-flight work, blocks consolidation while running/paused, and resumes cleanly', async (t) => {
  const localDir = mkdtempSync(join(tmpdir(), 'halo-mem-p2-pause-'));
  t.after(() => rmSync(localDir, { recursive: true, force: true }));
  initializeWorkspace(localDir);
  const store = new Store(join(localDir, 'app.sqlite'));
  t.after(() => store.close());
  store.memory.setAutoDistillEnabled(true);

  const thread = store.createThread('Pause test');
  const { run, input } = finishManualRun(store, thread.id, 'Remember to use ISO-8601 dates');
  // Make hot memory eligible for consolidation if not blocked by running/paused state.
  store.memory.incrementAutoWrites(25);

  let enteredExtractor!: () => void;
  const extractorEntered = new Promise<void>((resolve) => { enteredExtractor = resolve; });
  let extractorAborted = false;
  let blockExtractor = true;

  const distiller = new MemoryDistiller(localDir, store, undefined, false, {
    idleDebounceMs: 0,
    maxWaitMs: 0,
    retryBaseMs: 0,
    extractor: async ({ signal }) => {
      if (blockExtractor) {
        enteredExtractor();
        return await new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            extractorAborted = true;
            reject(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
      }
      return JSON.stringify({
        actions: [{
          action: 'remember',
          text: 'Use ISO-8601 dates',
          category: 'rule',
          runId: run.id,
          inputId: input.id,
          quote: 'use ISO-8601 dates',
        }],
      });
    },
  });

  const inFlight = distiller.tick(Date.now() + 600_000);
  await extractorEntered;
  // While #running is active, shouldConsolidate() must return false.
  assert.equal(distiller.shouldConsolidate(Date.now() + 8 * 86_400_000), false);

  await distiller.pause();
  await inFlight;
  assert.equal(extractorAborted, true);
  // While paused, tick() and shouldConsolidate() both return false.
  assert.equal(await distiller.tick(Date.now() + 600_000), false);
  assert.equal(distiller.shouldConsolidate(Date.now() + 8 * 86_400_000), false);

  // Resume allows distillation to complete normally.
  blockExtractor = false;
  distiller.resume();
  assert.equal(await distiller.tick(Date.now() + 600_000), true);
  assert.match(readWorkspaceFile(localDir, 'MEMORY.md'), /Use ISO-8601 dates/);
});
