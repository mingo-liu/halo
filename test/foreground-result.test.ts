import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { subagentTool } from '../apps/server/agent/subagents.ts';
import { Store } from '../apps/server/storage/store.ts';

test('a terminal foreground child waits for a durable result before issuing a receipt', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const run = store.createRun({ trigger: 'manual', requestKey: randomUUID(), prompt: 'research' });
  store.dispatchAttempt(store.createAttempt(run.id, 0), 1);
  const parent = store.getRun(run.id)!;
  const args = { mode: 'foreground', title: 'research', task: 'read' } as const;
  const child = store.createSubagent(parent, 7, args);
  store.finishRun(store.getRun(child.childRunId)!, 'succeeded', null);
  const tool = subagentTool(store, () => parent);
  const execute = () => Reflect.apply(tool.execute, tool, [args, { taskId: 7, conversationId: 1, commit: async () => 2 }]);
  assert.equal((await execute()).kind, 'sleep');
  assert.equal(store.toolReceipt(7), undefined);
  store.completeSubagent(child.childRunId, 'finished');
  await execute();
  assert.match(store.toolReceipt(7) ?? '', /finished/);
});
