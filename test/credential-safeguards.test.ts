import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { MemoryDistiller } from '../apps/server/agent/memory-distiller.ts';
import { initializeWorkspace, readWorkspaceFile } from '../apps/server/agent/workspace-memory.ts';
import { matchesStateCookie } from '../apps/server/connectors/auth/oauth-state.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { McpConnectorHost } from '../apps/server/connectors/mcp-host.ts';
import { Store } from '../apps/server/storage/store.ts';

test('stored credentials require the original IV and tag sizes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentials = new ConnectorCredentials(dir);
  const sealed = credentials.encrypt('fixture');
  const envelope = z.object({ iv: z.string(), tag: z.string(), data: z.string() }).parse(JSON.parse(sealed));
  const reader = new ConnectorCredentials(dir);
  assert.equal(reader.decrypt(sealed), 'fixture');
  for (const field of ['iv', 'tag'] as const) {
    const bytes = Buffer.from(envelope[field], 'base64');
    for (const invalid of [bytes.subarray(0, 8), Buffer.concat([bytes, Buffer.alloc(1)])]) {
      const text = JSON.stringify({ ...envelope, [field]: invalid.toString('base64') });
      assert.throws(() => reader.decrypt(text), { statusCode: 503 });
    }
  }
});

test('OAuth state cookies must match exactly once, including UTF-8 byte length', () => {
  const state = 'a'.repeat(43);
  for (const cookie of [undefined, 'key=', 'key=' + 'b'.repeat(43), 'key=中' + state.slice(1), 'key=' + state + '; key=' + state]) {
    assert.equal(matchesStateCookie(cookie, 'key=', state), false);
  }
  assert.ok(matchesStateCookie('other=x; key=' + state, 'key=', state));
});

test('Figma image exports reject insecure URLs but preserve signed HTTPS URLs', async (t) => {
  const host = new McpConnectorHost((_service, action) => action('fixture'));
  t.after(() => host.close());
  let image = 'http://example.org/image';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ images: { '1:1': image } }));
  const render = () => host.callTool('figma', 'export_node_image', { fileKey: 'file', nodeId: '1:1' });
  await assert.rejects(render(), { statusCode: 502 });
  image = 'https://example.org/image?signature=fixture';
  assert.equal(JSON.parse(await render()).imageUrl, image);
});

const githubPat = 'github_pat_' + 'a'.repeat(22) + '_' + 'b'.repeat(59);

test('distillation hides provider secrets in both retry and parked diagnostics', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-redaction-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.memory.setAutoDistillEnabled(true);
  const run = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: 'Remember this preference' });
  store.dispatchAttempt(store.createAttempt(run.id, 0), 1);
  store.finishRun(store.getRun(run.id)!, 'succeeded', null);
  const secrets = [githubPat, 'ya29.fixture-secret', 'AIza' + 'x'.repeat(35), 'xoxb-123-fixture', 'xoxp-456-fixture', githubPat];
  let index = 0;
  const distiller = new MemoryDistiller(dir, store, undefined, true, {
    extractor: async () => { throw new Error('provider returned ' + secrets[index++]); },
    maxRetries: secrets.length, retryBaseMs: 1,
  });
  for (const secret of secrets) {
    assert.ok(await distiller.tick(Date.now() + 600_000));
    const message = store.memory.getDistillQueueItem(run.threadId)?.lastError;
    assert.ok(message?.includes('[redacted]') && !message.includes(secret));
  }
  assert.equal(store.memory.getDistillQueueItem(run.threadId)?.reason, 'parked');
});

for (const resumed of [false, true]) {
  test(`distillation excludes fine-grained GitHub tokens from ${resumed ? 'resumed' : 'new'} plans`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'halo-pat-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    initializeWorkspace(dir);
    const store = new Store(':memory:');
    t.after(() => store.close());
    store.memory.setAutoDistillEnabled(true);
    const safe = 'I prefer short replies.';
    const run = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: safe + ' ' + githubPat });
    store.dispatchAttempt(store.createAttempt(run.id, 0), 1);
    store.finishRun(store.getRun(run.id)!, 'succeeded', null);
    const inputId = store.inputsForRun(run.id)[0]!.id;
    if (resumed) {
      const queue = store.memory.getDistillQueueItem(run.threadId)!;
      const job = store.memory.createDistillJob({
        id: randomUUID(), threadId: run.threadId, generation: queue.generation, fromSeq: 0, targetSeq: queue.targetSeq,
      });
      store.memory.saveDistillJobPlan(job.id, JSON.stringify([githubPat, safe].map((text, index) => ({
        action: 'remember', text, category: 'detail', operationKey: `distill:${job.id}:${index}`,
        sourceThreadId: run.threadId, sourceRunId: run.id, sourceInputId: inputId,
        spans: [{ spanStart: 0, spanEnd: safe.length, spanHash: 'fixture' }],
      }))));
    }
    const distiller = new MemoryDistiller(dir, store, undefined, true, {
      extractor: async () => JSON.stringify({ actions: [
        { text: githubPat, quote: safe },
        { text: 'Unsafe evidence', quote: githubPat },
        { text: safe, quote: safe },
      ].map(action => ({ ...action, runId: run.id, inputId })) }),
    });
    assert.ok(await distiller.tick(Date.now() + 600_000));
    const memory = readWorkspaceFile(dir, 'MEMORY.md');
    assert.ok(memory.includes(safe));
    assert.doesNotMatch(memory, /github_pat_|Unsafe evidence/);
  });
}
