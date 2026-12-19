import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryDistiller } from '../apps/server/agent/memory-distiller.ts';
import { initializeWorkspace, readWorkspaceFile } from '../apps/server/agent/workspace-memory.ts';
import { Store } from '../apps/server/storage/store.ts';

test('planned memory actions resume at the configured Unicode code point limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-unicode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const db = join(dir, 'app.sqlite');
  let store = new Store(db);
  t.after(() => store.close());
  store.memory.setAutoDistillEnabled(true);
  const text = '\u{1F680}'.repeat(501);
  const run = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: text });
  store.dispatchAttempt(store.createAttempt(run.id, 0), 1);
  store.finishRun(store.getRun(run.id)!, 'succeeded', null);
  const queue = store.memory.getDistillQueueItem(run.threadId)!;
  const job = store.memory.createDistillJob({
    id: randomUUID(), threadId: run.threadId, generation: queue.generation, fromSeq: 0, targetSeq: queue.targetSeq,
  });
  store.memory.saveDistillJobPlan(job.id, JSON.stringify([{
    action: 'remember', text, category: 'detail', operationKey: `distill:${job.id}:0`,
    sourceThreadId: run.threadId, sourceRunId: run.id, sourceInputId: store.inputsForRun(run.id)[0]!.id,
    spans: [{ spanStart: 0, spanEnd: text.length, spanHash: 'fixture' }],
  }]));
  store.close();
  store = new Store(db);
  const distiller = new MemoryDistiller(dir, store, undefined, true, { maxAutoEntryChars: 501 });
  await distiller.tick(Date.now() + 600_000);
  assert.equal(store.memory.getDistillJob(job.id)?.state, 'completed');
  assert.ok(readWorkspaceFile(dir, 'MEMORY.md').includes(text));
});
