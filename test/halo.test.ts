import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import type { InjectOptions } from 'fastify';
import { z } from 'zod';
import { history, inboxItem, run, runView, schedule, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';
import { createServer } from '../apps/server/http.ts';
import type { Config } from '../apps/server/config.ts';
import { nextOccurrence } from '../apps/server/schedules.ts';
import { Store } from '../apps/server/storage/store.ts';

const mutation = { 'x-halo-request': '1', 'content-type': 'application/json' };
const draft = {
  title: '每周简报', prompt: '写一份关于 SQLite 的简报', time: '09:00',
  period: { kind: 'daily' }, timezone: 'Asia/Singapore', enabled: true,
} satisfies Parameters<typeof nextOccurrence>[0];

test('schedule skips nonexistent local time and chooses the first repeated time', () => {
  const spring = { ...draft, time: '02:30', timezone: 'America/New_York' };
  const fall = { ...spring, time: '01:30' };
  assert.equal(nextOccurrence(spring, Date.parse('2026-03-08T00:00:00Z')), Date.parse('2026-03-09T06:30:00Z'));
  assert.equal(nextOccurrence(fall, Date.parse('2026-11-01T00:00:00Z')), Date.parse('2026-11-01T05:30:00Z'));
  assert.equal(nextOccurrence(fall, Date.parse('2026-11-01T05:30:00Z')), Date.parse('2026-11-02T06:30:00Z'));
});

test('due schedules create one task per occurrence and skip old backlogs', () => {
  const store = new Store(':memory:');
  try {
    const start = Date.parse('2026-03-01T00:00:00Z');
    const plan = store.writeSchedule(draft, randomUUID(), start);
    assert.ok(plan.nextRunAt);
    const later = Date.parse('2026-03-05T03:00:00Z');
    store.enqueueDue(later);
    store.enqueueDue(later);
    assert.equal(store.listRuns().length, 1);
    assert.equal(store.listRuns()[0]?.requestKey, `schedule:${plan.id}:${Date.parse('2026-03-05T01:00:00Z')}`);
    assert.equal(store.getSchedule(plan.id)?.nextRunAt, Date.parse('2026-03-06T01:00:00Z'));
  } finally { store.close(); }
});

test('getSchedule returns the matching schedule by id and undefined when missing', () => {
  const store = new Store(':memory:');
  try {
    const start = Date.parse('2026-03-01T00:00:00Z');
    const daily = store.writeSchedule(draft, randomUUID(), start);
    const weekly = store.writeSchedule({
      ...draft, title: '周一简报', period: { kind: 'weekly', weekday: 1 }, enabled: false,
    }, randomUUID(), start);
    assert.deepEqual(store.getSchedule(daily.id), daily);
    assert.deepEqual(store.getSchedule(weekly.id), weekly);
    assert.equal(store.getSchedule(randomUUID()), undefined);
  } finally { store.close(); }
});

test('SQLite-backed API keeps report downloads after reopen and no longer exposes note routes', { timeout: 35_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-test-'));
  const config = {
    dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1,
    origin: 'http://localhost:8788',
  } satisfies Config;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    server = await createServer(config);
    const publicConfig = await server.inject({ url: '/api/config' });
    assert.equal(publicConfig.statusCode, 200);
    assert.deepEqual(publicConfig.json(), { demo: true });
    assert.equal(publicConfig.headers['set-cookie'], undefined);
    assert.equal((await server.inject({ url: '/api/runs' })).statusCode, 200);
    assert.equal((await server.inject({ url: '/api/session' })).statusCode, 404);
    for (const url of ['/api/login', '/api/logout']) {
      assert.equal((await server.inject({ method: 'POST', url, headers: { 'x-halo-request': '1' } })).statusCode, 404);
    }
    assert.equal((await server.inject({
      method: 'POST', url: '/api/threads', payload: { title: '缺少请求标识' },
    })).statusCode, 403);
    assert.equal((await server.inject({
      method: 'POST', url: '/api/threads', headers: { ...mutation, origin: 'https://another.example' }, payload: { title: '跨站请求' },
    })).statusCode, 403);
    const initialThreads = thread.array().parse((await server.inject({ url: '/api/threads' })).json());
    assert.equal(initialThreads.length, 1);
    assert.equal(initialThreads[0]?.kind, 'main');

    async function request(method: InjectOptions['method'], url: string, payload?: object) {
      assert.ok(server);
      const headers = { 'x-halo-request': '1', origin: config.origin };
      if (!payload) return server.inject({ method, url, headers });
      return server.inject({ method, url, headers: { ...headers, 'content-type': 'application/json' }, payload });
    }
    async function waitFor(id: string, check: (item: RunView) => boolean) {
      for (let attempt = 0; attempt < 90; attempt += 1) {
        const response = await request('GET', `/api/runs/${id}`);
        assert.equal(response.statusCode, 200);
        const view = runView.parse(response.json());
        if (check(view)) return view;
        await setTimeout(150);
      }
      throw new Error(`Task ${id} did not reach the expected state`);
    }

    const created = thread.parse((await request('POST', '/api/threads', { title: '调研' })).json());
    const input = { key: randomUUID(), prompt: '调研 SQLite WAL，输出简报' };
    const submitUrl = `/api/threads/${created.id}/runs`;
    const submitted = await request('POST', submitUrl, input);
    assert.equal(submitted.statusCode, 202);
    const first = run.parse(submitted.json());
    assert.equal(run.parse((await request('POST', submitUrl, input)).json()).id, first.id);
    assert.equal((await request('POST', submitUrl, { ...input, prompt: '不同内容' })).statusCode, 409);
    const eventStream = request('GET', `/api/runs/${first.id}/events`);
    const done = await waitFor(first.id, (view) => view.run.status === 'succeeded');
    const events = await eventStream;
    assert.match(events.headers['content-type'] ?? '', /text\/event-stream/);
    const snapshots = events.body.split('\n').filter((line) => line.startsWith('data: '))
      .map((line) => runView.parse(JSON.parse(line.slice(6))));
    assert.equal(snapshots.at(-1)?.run.status, 'succeeded');
    assert.ok(snapshots.some(({ run }) => run.status === 'running' || run.status === 'queued'));
    assert.equal(done.artifacts.length, 1);
    assert.equal(done.items.filter((item) => item.kind === 'tool' && item.state === 'done').length, 3);
    assert.ok(history.parse((await request('GET', `/api/threads/${created.id}/messages`)).json())
      .items.some((item) => item.kind === 'message' && item.text === input.prompt));
    const report = done.artifacts[0];
    assert.ok(report);
    const download = await request('GET', `/api/artifacts/${report.id}`);
    assert.match(download.body, /https:\/\/sqlite\.org\/wal\.html/);
    assert.equal((await request('GET', '/api/notes')).statusCode, 404);
    assert.equal((await request('POST', '/api/notes', { artifactId: report.id })).statusCode, 404);
    assert.equal((await request('POST', `/api/approvals/${randomUUID()}/decision`, { decision: 'approved' })).statusCode, 404);

    await server.close();
    server = await createServer(config);
    assert.equal((await request('GET', `/api/artifacts/${report.id}`)).body, download.body);
    const plan = schedule.parse((await request('POST', '/api/schedules', draft)).json());
    const trial = run.parse((await request('POST', `/api/schedules/${plan.id}/runs`, { key: randomUUID() })).json());
    await waitFor(trial.id, (view) => view.run.status === 'succeeded');
    const inbox = inboxItem.array().parse((await request('GET', '/api/inbox')).json());
    assert.ok(inbox.some((item) => item.runId === trial.id && item.kind === 'result'));
  } finally {
    if (server) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('a task admitted before SIGKILL continues after restart', { timeout: 25_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-crash-'));
  const dataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const child = fork(fileURLToPath(new URL('./fixtures/crash-worker.ts', import.meta.url)), [dataDir], {
    env: { ...process.env, HALO_WORKSPACE_DIR: workspaceDir },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const ended = once(child, 'exit');
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    const ready = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(8000) }).then(([value]) => z.object({
        runId: z.uuid(),
      }).parse(value)),
      ended.then(() => { throw new Error('Worker exited before the task was running.'); }),
    ]);
    assert.ok(child.kill('SIGKILL'));
    await ended;
    server = await createServer({
      dataDir, workspaceDir, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1,
      origin: undefined,
    });
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const response: { statusCode: number; json(): unknown } = await server.inject({ url: `/api/runs/${ready.runId}` });
      assert.equal(response.statusCode, 200);
      const item = runView.parse(response.json());
      assert.notEqual(item.run.status, 'failed');
      if (item.run.status === 'succeeded') {
        assert.equal(item.artifacts.length, 1);
        assert.equal(item.items.filter((entry) => entry.kind === 'message' && entry.role === 'user').length, 1);
        return;
      }
      await setTimeout(100);
    }
    assert.fail('Task never reached a terminal state after restart.');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
    if (server) await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
