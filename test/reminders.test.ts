import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as modelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { Store } from '../apps/server/storage/store.ts';
import { timing } from '../apps/server/agent/schedule-tools.ts';
import { absoluteTime, nextOccurrence, preview } from '../apps/server/schedules.ts';
import { createServer } from '../apps/server/http.ts';
import { readConfig } from '../apps/server/config.ts';
import { configureModel } from './fixtures/model-settings.ts';
import { run, runView, schedule, thread } from '../packages/contracts/index.ts';
import { dispatchPush, endpoint, keys } from '../apps/server/push.ts';

const zone = 'Asia/Singapore';
const start = Date.parse('2026-01-30T00:00Z');
const input = {
  kind: 'reminder',
  title: 'Walk',
  prompt: 'Go outside',
  timezone: zone,
  enabled: true,
  ...timing('+30m', zone, start),
} as const;
test('relative, weekday, end date, leap day, missing dates and DST', () => {
  assert.equal(nextOccurrence(input, start), start + 1800000);
  assert.equal(
    nextOccurrence({ ...input, ...timing('+1d 15:00', zone, start) }, start),
    Date.parse('2026-01-31T07:00Z'),
  );
  assert.deepEqual(
    preview(
      { ...input, ...timing('weekly 1,2,3,4,5 09:00', zone, start), endAt: Date.parse('2026-02-02T01:00Z') },
      start,
    ),
    [start + 3600000, Date.parse('2026-02-02T01:00Z')],
  );
  assert.equal(
    nextOccurrence({ ...input, ...timing('monthly 31 09:00', zone, start) }, Date.parse('2026-02-01')),
    Date.parse('2026-03-31T01:00Z'),
  );
  assert.equal(
    nextOccurrence({ ...input, ...timing('monthly last 09:00', zone, start) }, Date.parse('2028-02-01')),
    Date.parse('2028-02-29T01:00Z'),
  );
  assert.throws(() => absoluteTime('2026-03-08', '02:30', 'America/New_York'));
});
test('restart delivers overdue reminder once without run, snooze is idempotent and versions protect edits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-plan-'));
  const path = join(root, 'db');
  let store = new Store(path);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const key = randomUUID();
  const plan = store.plans.create(input, { key, now: start });
  assert.deepEqual(store.plans.create(input, { key, now: start }), plan);
  assert.throws(() => store.plans.create({ ...input, title: 'changed' }, { key, now: start }));
  store.close();
  store = new Store(path);
  for (let i = 0; i < 2; i++) store.enqueueDue(start + 86400000 * 3);
  assert.equal(store.listRuns().length, 0);
  assert.equal(store.getSchedule(plan.id)?.status, 'completed');
  assert.equal(store.listInbox().length, 1);
  const notice = store.listInbox()[0]!;
  assert.equal(notice.kind, 'reminder');
  const later = store.plans.snooze(notice.id, 10);
  assert.equal(store.plans.snooze(notice.id, 10).id, later.id);
  assert.equal(store.listInbox()[0]?.read, true);
  store.plans.change(later.id, later.version, { enabled: false });
  assert.throws(() => store.plans.change(later.id, later.version, {}, 'cancel'));
  assert.equal(store.getSchedule(later.id)?.nextRunAt, null);
  assert.equal(keys(store).publicKey, keys(store).publicKey);
  assert.equal(endpoint.safeParse('https://localhost/private').success, false);
});
test('scheduled runs roll back with dispatch and cannot create plans', () => {
  const store = new Store(':memory:');
  try {
    const plan = store.plans.create({ ...input, kind: 'agent' }, { now: start });
    assert.throws(() =>
      store.plans.dispatch(start + 2000000, () => {
        throw new Error('fault');
      }),
    );
    assert.deepEqual(store.getSchedule(plan.id), plan);
    assert.deepEqual(store.plans.history(plan.id), []);
    store.enqueueDue(start + 2000000);
    const item = store.listRuns()[0]!;
    assert.equal(store.plans.history(plan.id)[0]?.runId, item.id);
    assert.throws(() => store.scheduleTool(item, 1, () => plan));
  } finally {
    store.close();
  }
});
test('model tool creates a reminder anchored to the input with a reusable operation receipt', async (t) => {
  let step = 0;
  const fixture = modelServer(async (req, res) => {
    for await (const _ of req) {
    }
    const first = step++ === 0;
    const delta = first
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: randomUUID(),
              type: 'function',
              function: {
                name: 'create_schedule',
                arguments: JSON.stringify({ kind: 'reminder', title: 'Walk', prompt: 'Go outside', timing: '+30m' }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Done' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({
          id: 'time',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'custom-model',
          choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const addr = fixture.address();
  assert.ok(addr && typeof addr === 'object');
  const root = await mkdtemp(join(tmpdir(), 'halo-plan-model-'));
  const server = await createServer(
    readConfig({ HALO_DATA_DIR: join(root, 'data'), HALO_WORKSPACE_DIR: join(root, 'workspace') }),
  );
  t.after(async () => {
    await server.close();
    fixture.close();
    await rm(root, { recursive: true, force: true });
  });
  await configureModel(server, {
    model: 'custom-model',
    api: 'chat-completions',
    apiKey: 'fixture-key',
    baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
  });
  const headers = { 'x-halo-request': '1' };
  const chat = thread.parse(
    (await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Reminders' } })).json(),
  );
  const item = run.parse(
    (
      await server.inject({
        method: 'POST',
        url: '/api/threads/' + chat.id + '/runs',
        headers,
        payload: { key: randomUUID(), prompt: 'Remind me in 30 minutes to walk', timezone: 'Pacific/Auckland' },
      })
    ).json(),
  );
  for (let n = 0; n < 150; n++) {
    const view = runView.parse((await server.inject({ url: '/api/runs/' + item.id })).json());
    if (view.run.status === 'succeeded') {
      const [plan] = schedule.array().parse((await server.inject({ url: '/api/schedules' })).json());
      assert.equal(plan?.timezone, 'Pacific/Auckland');
      assert.equal(plan?.nextRunAt, item.createdAt + 1800000, JSON.stringify(view.items));
      assert.deepEqual(JSON.parse(view.operations[0]?.result ?? 'null'), plan);
      return;
    }
    await setTimeout(50);
  }
  assert.fail('run timed out');
});

test('push queue retries offline devices without exposing reminder content', async () => {
  const store = new Store(':memory:');
  try {
    const db = store.plans.db;
    const url = 'https://fcm.googleapis.com/example';
    db.prepare('INSERT INTO devices VALUES(?,?)').run(
      url,
      JSON.stringify({
        endpoint: url,
        keys: { auth: 'YWJj', p256dh: 'YWJj' },
      }),
    );
    store.plans.create(input, { now: start });
    store.enqueueDue(start + 1800000);
    const job = () => db.prepare('SELECT * FROM deliveries').get();
    dispatchPush(store, async () => {
      throw new Error('offline');
    });
    await setTimeout(0);
    assert.equal(job()?.attempt, 1);
    assert.ok(Number(job()?.retryAt) > Date.now());
    db.exec('UPDATE deliveries SET retryAt=0');
    let message = '';
    dispatchPush(store, async (_, payload) => {
      message = String(payload);
      return { statusCode: 201, headers: {}, body: '' };
    });
    await setTimeout(0);
    assert.deepEqual(JSON.parse(message), { event: store.listInbox()[0]?.id });
    assert.equal(job(), undefined);
  } finally {
    store.close();
  }
});
