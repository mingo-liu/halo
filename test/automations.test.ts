import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listAutomations } from '../apps/server/automations/views.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { automationSummary, schedule, watchView } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };

test('automations combine existing plans and pending watches without executing them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'halo-automations-'));
  const server = await createServer(readConfig({
    HALO_DATA_DIR: join(root, 'data'), HALO_WORKSPACE_DIR: join(root, 'workspace'), HALO_DEMO: '1',
  }));
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const plan = schedule.parse((await server.inject({
    method: 'POST', url: '/api/schedules', headers,
    payload: { kind: 'reminder', title: 'Lunch', prompt: 'Lunch', time: '12:00',
      timezone: 'UTC', period: { kind: 'daily' }, enabled: true },
  })).json());
  const watch = watchView.parse((await server.inject({
    method: 'POST', url: '/api/watches', headers,
    payload: { key: randomUUID(), input: { title: 'Release', timezone: 'UTC',
      rule: { kind: 'github.issue_state', owner: 'owner', repository: 'repo', number: 42 } } },
  })).json());
  const rows = automationSummary.array().parse((await server.inject('/api/automations')).json());
  assert.deepEqual(rows, listAutomations([plan], [watch]));
  assert.equal(rows.find(row => row.kind === 'schedule')?.next?.time, plan.nextRunAt);
  assert.equal(rows.find(row => row.kind === 'watch')?.item.status, 'pending');
  assert.deepEqual((await server.inject('/api/runs')).json(), []);
  assert.deepEqual((await server.inject('/api/inbox')).json(), []);

  const tied = listAutomations([{ ...plan, kind: 'agent' }], [
    { ...watch, id: plan.id, updatedAt: plan.updatedAt, status: 'blocked' },
  ]);
  assert.deepEqual(tied.map(row => row.kind), ['schedule', 'watch']);
  assert.ok(tied[0]?.capabilities.includes('trial'));
  assert.equal(tied[1]?.item.status, 'blocked');
  assert.deepEqual(tied[1]?.capabilities, ['edit', 'cancel']);
  assert.equal(listAutomations([plan], [{ ...watch, updatedAt: plan.updatedAt + 1 }])[0]?.kind, 'watch');
});
