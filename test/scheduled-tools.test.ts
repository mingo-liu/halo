import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { haloTools } from '../apps/server/agent/tools.ts';
import { readConfig } from '../apps/server/config.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { Store } from '../apps/server/storage/store.ts';

test('scheduled calls are blocked before reserving budget or recording an operation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-scheduled-tools-'));
  const store = new Store(':memory:');
  const connectors = new ConnectorManager(store, root);
  t.after(async () => {
    await connectors.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = readConfig({ HALO_DATA_DIR: root, HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1' });
  // Invoke the gate directly because Pi rejects unoffered model calls before reaching it.
  const handlers = haloTools(store, config, connectors).hooks?.find((hook) => 'beforeTool' in hook.handlers)?.handlers;
  assert.ok(handlers && 'beforeTool' in handlers && typeof handlers.beforeTool === 'function');
  const reserve = t.mock.method(store, 'reserveTool');
  let taskId = 0;
  for (const trigger of ['schedule', 'trial'] as const) {
    const run = store.createRun({ prompt: 'scheduled', trigger, requestKey: randomUUID(), scheduleId: randomUUID() });
    const conversationId = ++taskId;
    store.setConversation(run.threadId, conversationId);
    store.dispatchAttempt(store.createAttempt(run.id, 0), conversationId);
    for (const name of ['propose_email', 'propose_watch', 'propose_follow_up', 'drive__create_folder']) {
      const decision: unknown = await handlers.beforeTool({ name, id: randomUUID(), arguments: {} }, { taskId: ++taskId, conversationId });
      assert.ok(decision && typeof decision === 'object' && 'block' in decision && decision.block, name);
    }
    assert.equal(store.operationsForRun(run.id).length, 0);
    assert.equal(store.accessRequestsForRun(run.id).length, 0);
    assert.equal(reserve.mock.callCount(), 0);
  }
});
