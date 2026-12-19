import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { initializeWorkspace, loadWorkspaceContext, MemoryMutationService } from '../apps/server/agent/workspace-memory.ts';
import { Store } from '../apps/server/storage/store.ts';
import { fetchGmailWatchCandidates } from '../apps/server/watches/sources.ts';

test('50 watch views use five statements including connector snapshots', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  for (let i = 0; i < 50; i++) {
    store.watches.create({ title: String(i), timezone: 'UTC', intervalMinutes: 15,
      rule: { kind: 'gmail.reply', threadId: 'thread', sentMessageId: 'message' } });
  }
  const now = Date.now();
  store.watches.setCooldown('google', 'default', 'gmail', now + 60000);
  const queries = t.mock.method(DatabaseSync.prototype, 'prepare');
  const snapshots = store.connectors.watchSnapshots(false, true);
  const views = store.watches.listViews(snapshots, now);
  assert.equal(queries.mock.callCount(), 5);
  assert.equal(views.length, 50);
  const gmail = snapshots.get('gmail');
  assert.ok(gmail);
  assert.deepEqual(views, store.watches.listRaw().map((watch) => store.watches.toView(watch, gmail, now)));
});

test('unchanged memory context avoids write transactions and still detects external edits', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'halo-index-'));
  const store = new Store(':memory:');
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  initializeWorkspace(directory);
  const service = new MemoryMutationService(directory, store);
  service.syncIndex();
  const transaction = t.mock.method(store.memory, 'transaction');
  loadWorkspaceContext(directory, true, service);
  assert.equal(transaction.mock.callCount(), 0);
  writeFileSync(join(directory, 'MEMORY.md'), 'new text');
  assert.equal(loadWorkspaceContext(directory, true, service).memory, 'new text');
});

test('Gmail candidate metadata uses four workers and retains list order', async (t) => {
  const messages = Array.from({ length: 12 }, (_, i) => ({ id: 'm' + i, threadId: 't' + i }));
  let active = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = new URL(url).pathname.split('/').at(-1);
    if (id === 'messages') return Response.json({ messages });
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, id === 'm0' ? 20 : 1));
    active--;
    return Response.json({ id });
  });
  const results = await fetchGmailWatchCandidates('fake');
  assert.equal(peak, 4);
  assert.deepEqual(results.map((item) => item.sentMessageId), messages.map((item) => item.id));
});

test('Gmail rate limiting stops further metadata work', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (new URL(url).pathname.endsWith('/messages')) {
      return Response.json({ messages: Array.from({ length: 10 }, (_, i) => ({ id: 'm' + i, threadId: 't' + i })) });
    }
    calls++;
    return Response.json({}, { status: 429 });
  });
  await assert.rejects(fetchGmailWatchCandidates('fake'), { kind: 'rate_limited' });
  assert.equal(calls, 4);
});
