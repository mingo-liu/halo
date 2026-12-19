import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { WatchInput } from '../packages/contracts/watches.ts';
import { Store } from '../apps/server/storage/store.ts';
import { Watches } from '../apps/server/storage/watches.ts';
import type { WatchConnectorSnapshot } from '../apps/server/storage/watches.ts';
import { WatchSourceError } from '../apps/server/watches/sources.ts';
import type { WatchSourceReader } from '../apps/server/watches/sources.ts';
import { WatchWorker } from '../apps/server/watches/worker.ts';
import { dispatchPush } from '../apps/server/push.ts';
import { timing } from '../apps/server/agent/schedule-tools.ts';

const execute = promisify(execFile);
const backupScript = fileURLToPath(new URL('../apps/server/storage/backup.ts', import.meta.url));

const ghInput: WatchInput = {
  title: 'Track Issue #7',
  timezone: 'Asia/Singapore',
  intervalMinutes: 15,
  rule: { kind: 'github.issue_state', owner: 'octo', repository: 'halo', number: 7 },
};

function ghSnapshot(revision: string, subject = 'octocat', permissionMode: 'allow' | 'ask' | 'deny' = 'allow'): WatchConnectorSnapshot {
  return {
    permissionMode,
    binding: {
      providerId: 'github',
      accountKey: 'default',
      subject,
      accountLabel: subject,
      serviceRevision: revision,
    },
  };
}

test('lease crash recovery, stale result rejection, push rollback, and backup quarantine', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-watch-rec-'));
  const dataDir = join(root, 'data');
  await mkdir(dataDir);
  const dbPath = join(dataDir, 'app.sqlite');
  t.after(() => rm(root, { recursive: true, force: true }));

  const rev = randomUUID();
  let now = Date.parse('2026-12-17T08:00:00Z');
  let store = new Store(dbPath);
  const piDb = new DatabaseSync(join(dataDir, 'pi.sqlite'));
  piDb.close();

  // Seed existing schedule to prove migration/watch operations preserve schedules.
  const sched = store.plans.create({
    kind: 'reminder',
    title: 'Keep me',
    prompt: 'Keep me',
    timezone: 'Asia/Singapore',
    enabled: true,
    ...timing('+30m', 'Asia/Singapore', now),
  }, { now });

  // Subscribe a push device.
  const pushEndpoint = 'https://fcm.googleapis.com/watch-test';
  store.plans.db.prepare('INSERT INTO devices VALUES(?,?)').run(
    pushEndpoint,
    JSON.stringify({ endpoint: pushEndpoint, keys: { auth: 'YWJj', p256dh: 'YWJj' } }),
  );

  const created = store.watches.create(ghInput, { key: randomUUID(), now });
  const enabled = store.watches.enable(created.id, created.version, rev, ghSnapshot(rev), now);
  assert.equal(enabled.status, 'active');

  // Claim lease and simulate process crash before commit!
  const crashedClaim = store.watches.claimDue({ now, leaseMs: 60_000, busySlots: new Set(), maxClaims: 3 });
  assert.equal(crashedClaim.length, 1);
  store.close();

  // Reopen after lease expires -> should re-claim and commit cleanly.
  now += 61_000;
  store = new Store(dbPath);
  assert.equal(store.getSchedule(sched.id)?.title, 'Keep me');

  let state: 'open' | 'closed' = 'open';
  const reader: WatchSourceReader = {
    async observe() {
      return { kind: 'github.issue_state', resourceId: 'I_7', state, stateReason: null, updatedAt: now, etag: `"e-${state}"` };
    },
  };
  const worker = new WatchWorker({
    store,
    reader,
    connectorSnapshot: () => ghSnapshot(rev),
    clock: () => now,
    jitter: () => 0,
  });

  // First check establishes baseline silently.
  assert.equal(await worker.tick(), 1);
  await worker.drain();
  assert.equal(store.listInbox().length, 0);

  // Late stale commit using old crashedClaim must be dropped!
  const stale = store.watches.commitCheck({
    claimed: crashedClaim[0]!,
    now,
    connector: ghSnapshot(rev),
    nextStatus: 'active',
    baseline: { kind: 'github.issue_state', resourceId: 'I_7', state: 'closed', stateReason: null },
    etag: null,
    nextCheckAt: now + 900_000,
    lastSuccessAt: now,
    failureCount: 0,
    degradedNotified: false,
    cooldownSince: null,
    errorCode: null,
    event: {
      kind: 'issue_state',
      observedAt: now,
      sourceAt: now,
      enqueuePush: true,
      delta: { title: ghInput.title, summary: 'stale' },
    },
  });
  assert.equal(stale.stale, true);
  assert.equal(store.listInbox().length, 0);

  // State changes to closed -> emits 1 inbox event + 1 push delivery.
  state = 'closed';
  now += 15 * 60_000;
  assert.equal(await worker.tick(), 1);
  await worker.drain();
  assert.equal(store.listInbox().length, 1);
  const inboxEv = store.listInbox()[0]!;
  assert.equal(inboxEv.kind, 'watch');

  // Push failure keeps in-app event intact.
  dispatchPush(store, async () => { throw new Error('offline'); });
  assert.equal(store.listInbox().length, 1);

  // Run backup script: backup copy must pause active watches while live DB stays active!
  const { stdout } = await execute(process.execPath, [backupScript, join(root, 'backups')], {
    env: { ...process.env, HOME: join(root, 'home'), HALO_DATA_DIR: dataDir },
  });
  const backupStore = new Store(join(stdout.trim(), 'app.sqlite'));
  try {
    const backedUp = backupStore.watches.get(created.id);
    assert.equal(backedUp?.status, 'paused');
    assert.equal(backedUp?.statusReason, 'backup_restored');
    assert.equal(backupStore.watches.getState(created.id)?.nextCheckAt, null);
  } finally {
    backupStore.close();
  }
  assert.equal(store.watches.get(created.id)?.status, 'active');

  await worker.close();
  store.close();
});

test('transaction failure rolls back event, push queue, and baseline together', () => {
  const db = new DatabaseSync(':memory:');
  const store = new Store(':memory:');
  try {
    // Test using direct Watches instance with failing queuePush hook.
    const innerDb = store.plans.db;
    let shouldFail = true;
    const watches = new Watches(innerDb, (work) => {
      innerDb.exec('BEGIN IMMEDIATE');
      try {
        const res = work();
        innerDb.exec('COMMIT');
        return res;
      } catch (e) {
        innerDb.exec('ROLLBACK');
        throw e;
      }
    }, (eventId) => {
      if (shouldFail) throw new Error('injected push queue failure');
      store.plans.queue(eventId);
    });
    const rev = randomUUID();
    const now = 1_700_000_000_000;
    const w = watches.create(ghInput, { now });
    watches.enable(w.id, w.version, rev, ghSnapshot(rev), now);
    const [claim] = watches.claimDue({ now, leaseMs: 60_000, busySlots: new Set(), maxClaims: 1 });
    assert.ok(claim);

    assert.throws(() => watches.commitCheck({
      claimed: claim,
      now: now + 100,
      connector: ghSnapshot(rev),
      nextStatus: 'active',
      baseline: { kind: 'github.issue_state', resourceId: 'I_7', state: 'closed', stateReason: null },
      etag: '"e1"',
      nextCheckAt: now + 900_000,
      lastSuccessAt: now + 100,
      failureCount: 0,
      degradedNotified: false,
      cooldownSince: null,
      errorCode: null,
      event: { kind: 'issue_state', observedAt: now + 100, sourceAt: now, enqueuePush: true, delta: { title: 't', summary: 's' } },
    }), /injected push queue failure/);

    // Everything rolled back: baseline still null, sequence still 0, no watch_events.
    assert.equal(watches.getState(w.id)?.baseline, null);
    assert.equal(watches.getState(w.id)?.sequence, 0);
    assert.equal(watches.listInboxItems().length, 0);

    // Retry succeeds cleanly once push queue recovers.
    shouldFail = false;
    const ok = watches.commitCheck({
      claimed: claim,
      now: now + 200,
      connector: ghSnapshot(rev),
      nextStatus: 'active',
      baseline: { kind: 'github.issue_state', resourceId: 'I_7', state: 'closed', stateReason: null },
      etag: '"e1"',
      nextCheckAt: now + 900_000,
      lastSuccessAt: now + 200,
      failureCount: 0,
      degradedNotified: false,
      cooldownSince: null,
      errorCode: null,
      event: { kind: 'issue_state', observedAt: now + 200, sourceAt: now, enqueuePush: true, delta: { title: 't', summary: 's' } },
    });
    assert.equal(ok.committed, true);
    assert.equal(watches.listInboxItems().length, 1);
  } finally {
    db.close();
    store.close();
  }
});

test('permission downgrade to ask/deny and disconnect block watches silently without push storm, and account switch prevents resume', () => {
  const store = new Store(':memory:');
  try {
    const rev1 = randomUUID();
    const rev2 = randomUUID();
    const now = 1_700_000_000_000;
    store.connectors.setPermissions({ github: 'allow' });
    store.connectors.saveAccountAndServices(
      { providerId: 'github', accountKey: 'default', subject: 'alice', label: 'alice', encryptedCredential: 'enc', metadata: {}, updatedAt: now },
      [{ serviceId: 'github', providerId: 'github', accountKey: 'default', revision: rev1, checkedAt: now, message: '', state: {} }],
    );

    const w = store.watches.create(ghInput, { now });
    store.watches.enable(w.id, w.version, rev1, ghSnapshot(rev1, 'alice'), now);
    assert.equal(store.watches.get(w.id)?.status, 'active');

    // User changes permission to ask -> watch blocked immediately, zero inbox spam.
    store.connectors.setPermissions({ github: 'ask' });
    assert.equal(store.watches.get(w.id)?.status, 'blocked');
    assert.equal(store.watches.get(w.id)?.statusReason, 'permission_changed');
    assert.equal(store.listInbox().length, 0);

    // User switches account to bob -> cannot resume without editing target!
    store.connectors.setPermissions({ github: 'allow' });
    store.connectors.saveAccountAndServices(
      { providerId: 'github', accountKey: 'default', subject: 'bob', label: 'bob', encryptedCredential: 'enc2', metadata: {}, updatedAt: now + 10 },
      [{ serviceId: 'github', providerId: 'github', accountKey: 'default', revision: rev2, checkedAt: now + 10, message: '', state: {} }],
      [],
      ['github'],
    );
    const current = store.watches.get(w.id)!;
    assert.throws(
      () => store.watches.enable(current.id, current.version, rev2, ghSnapshot(rev2, 'bob'), now + 20),
      /连接账号已更换/,
    );
  } finally {
    store.close();
  }
});

test('429 cooldown persists across restarts, 3 consecutive transient errors emit exactly one degraded event, and cleanup preserves sequence/baseline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'halo-watch-fault-'));
  const dbPath = join(root, 'app.sqlite');
  let now = 1_700_000_000_000;
  const rev = randomUUID();
  let store = new Store(dbPath);
  try {
    const key = randomUUID();
    const w = store.watches.create(ghInput, { key, now });
    store.watches.enable(w.id, w.version, rev, ghSnapshot(rev), now);

    let mode: '429' | '500' | 'ok' = '429';
    const reader: WatchSourceReader = {
      async observe() {
        if (mode === '429') throw new WatchSourceError({ kind: 'rate_limited', code: 'rate_limited', message: '429', retryAfterAt: now + 300_000 });
        if (mode === '500') throw new WatchSourceError({ kind: 'transient', code: 'http_500', message: '500' });
        return { kind: 'github.issue_state', resourceId: 'I_7', state: 'open', stateReason: null, updatedAt: now, etag: '"e1"' };
      },
    };
    let worker = new WatchWorker({ store, reader, connectorSnapshot: () => ghSnapshot(rev), clock: () => now, jitter: () => 0 });
    assert.equal(await worker.tick(), 1);
    await worker.drain();
    // 429 does NOT increment failureCount.
    assert.equal(store.watches.getState(w.id)?.failureCount, 0);
    await worker.close();
    store.close();

    // Restart during cooldown -> must NOT claim even if requestCheck is called!
    now += 60_000;
    store = new Store(dbPath);
    store.watches.requestCheck(w.id, now);
    worker = new WatchWorker({ store, reader, connectorSnapshot: () => ghSnapshot(rev), clock: () => now, jitter: () => 0 });
    assert.equal(await worker.tick(), 0);

    // After cooldown expires -> 3 consecutive 500s emit exactly 1 degraded event, 4th does NOT emit another.
    mode = '500';
    now += 240_000;
    for (let i = 0; i < 4; i += 1) {
      assert.equal(await worker.tick(), 1);
      await worker.drain();
      now = store.watches.getState(w.id)!.nextCheckAt!;
    }
    const degradedEvents = store.watches.listEvents(w.id).items;
    assert.equal(degradedEvents.length, 1);
    assert.equal(degradedEvents[0]?.kind, 'degraded');

    // Success resets failureCount and degradedNotified.
    mode = 'ok';
    assert.equal(await worker.tick(), 1);
    await worker.drain();
    assert.equal(store.watches.getState(w.id)?.failureCount, 0);
    assert.equal(store.watches.getState(w.id)?.degradedNotified, false);

    // Mark event read and run cleanup > 90 days later -> event pruned, baseline & sequence preserved!
    store.markRead(degradedEvents[0]!.id);
    const cleaned = store.watches.cleanup({ now: now + 91 * 86_400_000 });
    assert.equal(cleaned.eventsRemoved, 1);
    assert.equal(store.watches.getState(w.id)?.sequence, 1);
    assert.ok(store.watches.getState(w.id)?.baseline);

    // Cancel and delete -> tombstone returns 410 on same key replay; 7d cleanup removes tombstone.
    const cur = store.watches.get(w.id)!;
    store.watches.cancel(cur.id, cur.version, now);
    store.watches.delete(cur.id, now);
    assert.throws(() => store.watches.create(ghInput, { key, now: now + 1000 }), /已被删除/);
    const tombCleanup = store.watches.cleanup({ now: now + 8 * 86_400_000 });
    assert.equal(tombCleanup.requestsRemoved, 1);

    await worker.close();
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('WatchWorker catches snapshot/callback/commit errors without unhandled rejections and truncates long summaries', async () => {
  const store = new Store(':memory:');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const rev = randomUUID();
    let now = 1_700_000_000_000;
    const reported: Array<{ error: unknown; watchId?: string }> = [];

    // Case 1: connectorSnapshot throws before try/catch in #execute.
    const w1 = store.watches.create(ghInput, { now });
    store.watches.enable(w1.id, w1.version, rev, ghSnapshot(rev), now);
    const worker1 = new WatchWorker({
      store,
      reader: {
        async observe() {
          throw new Error('should not be reached');
        },
      },
      connectorSnapshot: () => {
        throw new Error('snapshot boom');
      },
      clock: () => now,
      jitter: () => 0,
      onReport: (error, watchId) => reported.push({ error, watchId }),
    });
    assert.equal(await worker1.tick(), 1);
    await worker1.drain();
    assert.equal(worker1.metrics.inFlight, 0);
    assert.equal(reported.length, 1);
    assert.equal(reported[0]?.watchId, w1.id);
    assert.match(String(reported[0]?.error), /snapshot boom/);
    await worker1.close();

    // Case 2: onAuthFailure throws and oversized userMessage is truncated to <= 1000 chars.
    now += 61_000;
    reported.length = 0;
    const longMsg = 'x'.repeat(1500);
    const worker2 = new WatchWorker({
      store,
      reader: {
        async observe() {
          throw new WatchSourceError({ kind: 'auth_invalid', code: 'auth_invalid', message: longMsg });
        },
      },
      connectorSnapshot: () => ghSnapshot(rev),
      onAuthFailure: () => {
        throw new Error('auth callback boom');
      },
      clock: () => now,
      jitter: () => 0,
      onReport: (error, watchId) => reported.push({ error, watchId }),
    });
    assert.equal(await worker2.tick(), 1);
    await worker2.drain();
    assert.equal(reported.length, 1);
    assert.match(String(reported[0]?.error), /auth callback boom/);
    assert.equal(store.watches.get(w1.id)?.status, 'blocked');
    const events = store.watches.listEvents(w1.id).items;
    assert.equal(events.length, 1);
    assert.ok(events[0]!.delta.summary.length <= 1000);
    await worker2.close();

    // Case 3: commitCheck throws inside catch branch (e.g. SQLITE_BUSY).
    const w3 = store.watches.create({ ...ghInput, title: 'Commit Fail Watch' }, { now });
    store.watches.enable(w3.id, w3.version, rev, ghSnapshot(rev), now);
    reported.length = 0;
    const originalCommit = store.watches.commitCheck.bind(store.watches);
    store.watches.commitCheck = () => {
      throw new Error('SQLITE_BUSY');
    };
    try {
      const worker3 = new WatchWorker({
        store,
        reader: {
          async observe() {
            throw new WatchSourceError({ kind: 'blocked', code: 'not_found', message: 'gone' });
          },
        },
        connectorSnapshot: () => ghSnapshot(rev),
        clock: () => now,
        jitter: () => 0,
        onReport: (error, watchId) => reported.push({ error, watchId }),
      });
      assert.equal(await worker3.tick(), 1);
      await worker3.drain();
      assert.equal(worker3.metrics.inFlight, 0);
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.watchId, w3.id);
      assert.match(String(reported[0]?.error), /SQLITE_BUSY/);
      await worker3.close();
    } finally {
      store.watches.commitCheck = originalCommit;
    }

    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    store.close();
  }
});

test('demo skips claims, stale checks and maintenance release only their own leases', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = Date.now();
  const rev = randomUUID();
  const watch = store.watches.create(ghInput, { now });
  store.watches.enable(watch.id, watch.version, rev, ghSnapshot(rev), now);
  const options = {
    store, clock: () => now, connectorSnapshot: () => ghSnapshot(rev),
    reader: { async observe({ signal }: { signal: AbortSignal }): Promise<never> {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } },
  };
  const demo = new WatchWorker({ ...options, demo: true });
  assert.equal(await demo.tick(), 0);
  await demo.close();
  const stale = new WatchWorker({ ...options, connectorSnapshot: () => ghSnapshot(randomUUID()) });
  assert.equal(await stale.tick(), 1);
  await stale.drain();
  assert.equal(store.watches.getState(watch.id)?.leaseId, null);
  await stale.close();
  const worker = new WatchWorker(options);
  assert.equal(await worker.tick(), 1);
  await worker.pauseAndDrain();
  assert.equal(store.watches.getState(watch.id)?.leaseId, null);
  await worker.close();
  const claim = { now, leaseMs: 100, busySlots: new Set<string>(), maxClaims: 1 };
  const first = store.watches.claimDue(claim)[0]!;
  const second = store.watches.claimDue({ ...claim, now: now + 101 })[0]!;
  assert.equal(store.watches.releaseLease(first), false);
  assert.equal(store.watches.getState(watch.id)?.leaseId, second.leaseId);
});
