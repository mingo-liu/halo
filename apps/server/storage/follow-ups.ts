import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { followUp, followUpEvent, followUpInput, followUpView, watchServiceForRule } from '../../../packages/contracts/index.ts';
import type { FollowUp, FollowUpInput, FollowUpEvent, FollowUpInbox, FollowUpView, WatchServiceId } from '../../../packages/contracts/index.ts';
import { checkInPlan, conflict, continueSource, nextDue, watchPlan } from '../automations/follow-ups.ts';
import { HttpError, required } from '../errors.ts';
import type { Plans } from './plans.ts';
import type { Watches, WatchCommitInput, WatchConnectorSnapshot } from './watches.ts';
import { sqliteQueries } from './sqlite-helpers.ts';

export function installFollowUps(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS follow_ups(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS follow_up_rounds(
      followUpId TEXT NOT NULL REFERENCES follow_ups(id) ON DELETE CASCADE, round INTEGER NOT NULL,
      scheduleId TEXT UNIQUE REFERENCES schedules(id), watchId TEXT UNIQUE REFERENCES watches(id),
      dueAt INTEGER, serviceRevision TEXT, PRIMARY KEY(followUpId,round),
      CHECK ((scheduleId IS NULL) <> (watchId IS NULL)),
      CHECK ((serviceRevision IS NULL) = (watchId IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS follow_up_events(
      id TEXT PRIMARY KEY, followUpId TEXT NOT NULL REFERENCES follow_ups(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL, round INTEGER NOT NULL, kind TEXT NOT NULL, time INTEGER NOT NULL,
      sourceKey TEXT UNIQUE, summary TEXT NOT NULL, note TEXT, dueAt INTEGER, read INTEGER DEFAULT 0,
      UNIQUE(followUpId,sequence)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS follow_up_recent ON follow_up_events(time DESC);
    CREATE TABLE IF NOT EXISTS follow_up_requests(
      key TEXT PRIMARY KEY, hash TEXT NOT NULL, followUpId TEXT NOT NULL, result TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS follow_up_request_owner ON follow_up_requests(followUpId);
  `);
}

const row = z.object({ data: z.string() }).transform(r => followUp.parse(JSON.parse(r.data)));
const viewFields = z.object({
  watchId: z.uuid().nullable(), roundDueAt: z.int().nullable(), accountLabel: z.string().nullable(), accountKey: z.string().nullable(),
  subject: z.string().nullable(), lastSuccessAt: z.int().nullable(), nextCheckAt: z.int().nullable(),
});
const viewColumns = 'w.id AS watchId, r.dueAt AS roundDueAt, w.accountLabel, w.accountKey, w.subject, s.lastSuccessAt, s.nextCheckAt';
const watchJoins = `LEFT JOIN watches w ON w.id=r.watchId LEFT JOIN watch_state s ON s.watchId=r.watchId`;
const currentRound = `LEFT JOIN follow_up_rounds r ON r.followUpId=f.id AND r.round=json_extract(f.data,'$.round')
  ${watchJoins}`;
const roundRow = z.object({
  followUpId: z.uuid(), round: z.int(), scheduleId: z.uuid().nullable(), watchId: z.uuid().nullable(),
  dueAt: z.int().nullable(), serviceRevision: z.uuid().nullable(),
});
type Snapshot = (service: WatchServiceId) => WatchConnectorSnapshot;
type Command = {
  key: string; expectedVersion: number; serviceRevision?: string; deadlineAt?: number; note?: string;
};
type Action = 'enable' | 'pause' | 'cancel' | 'complete' | 'continue';
type Tx = <T>(change: () => T) => T;

export class FollowUps {
  readonly #db: DatabaseSync;
  readonly #tx: Tx;
  readonly #plans: Plans;
  readonly #watches: Watches;
  readonly #q;
  constructor(db: DatabaseSync, tx: Tx, plans: Plans, watches: Watches) {
    this.#db = db;
    this.#tx = tx;
    this.#plans = plans;
    this.#watches = watches;
    this.#q = sqliteQueries(db);
  }

  get(id: string) {
    return required(this.#q.one(row, 'SELECT data FROM follow_ups WHERE id=?', id));
  }

  #round(item: FollowUp) {
    return this.#q.one(roundRow, 'SELECT * FROM follow_up_rounds WHERE followUpId=? AND round=?', item.id, item.round);
  }

  #save(item: FollowUp) {
    this.#db.prepare('INSERT INTO follow_ups VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(item.id, JSON.stringify(followUp.parse(item)));
  }

  #event(item: FollowUp, kind: FollowUpEvent['kind'], summary = '', note?: string, key?: string, push = false) {
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO follow_up_events(id, followUpId, sequence, round, kind, time, sourceKey, summary, note, dueAt)
      SELECT ?,?,COALESCE(MAX(sequence),0)+1,?,?,?,?,?,?,? FROM follow_up_events WHERE followUpId=?`)
      .run(id, item.id, item.round, kind, item.updatedAt, key ?? null, summary, note ?? null,
        this.#round(item)?.dueAt ?? null, item.id);
    if (push) this.#plans.queue(id);
  }

  #request(key: string, input: unknown, change: () => FollowUp): FollowUp {
    return this.#tx(() => {
      const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const old = this.#db.prepare('SELECT hash,result FROM follow_up_requests WHERE key=?').get(key);
      if (old) {
        if (old.hash !== hash || typeof old.result !== 'string') conflict();
        return followUp.parse(JSON.parse(old.result));
      }
      const result = change();
      this.#db.prepare('INSERT INTO follow_up_requests VALUES(?,?,?,?)').run(key, hash, result.id, JSON.stringify(result));
      return result;
    });
  }

  create(input: FollowUpInput, key: string, sourceRunId: string | null = null, now = Date.now()) {
    const data = followUpInput.parse(input);
    return this.#request(key, ['create', data, sourceRunId], () => {
      const item = followUp.parse({ ...data, id: randomUUID(), status: 'pending', phase: null, round: 0,
        version: 1, sourceRunId, createdAt: now, updatedAt: now, canContinue: false });
      this.#save(item);
      this.#event(item, 'create');
      return item;
    });
  }

  view(item: FollowUp, snapshot: Snapshot, now = Date.now()): FollowUpView {
    // Replayed commands can refer to an earlier round than the current one.
    const fields = this.#q.one(viewFields, `SELECT ${viewColumns} FROM follow_up_rounds r ${watchJoins}
      WHERE r.followUpId=? AND r.round=?`, item.id, item.round);
    return this.#project(item, fields, snapshot, now);
  }

  #project(item: FollowUp, fields: z.infer<typeof viewFields> | undefined, snapshot: Snapshot, now: number): FollowUpView {
    const base = { ...item, account: null, nextAt: null, lastSuccessAt: null };
    const waiting = item.status === 'active' && item.phase === 'waiting';
    if (item.source.kind === 'check_in') {
      return { ...base, nextAt: waiting ? fields?.roundDueAt ?? null : item.status === 'pending' ? nextDue(item, now) : null };
    }
    const connector = snapshot(watchServiceForRule(item.source));
    const { binding, permissionMode } = connector;
    const mismatch = !!fields?.watchId && !!binding && (fields.subject !== binding.subject || fields.accountKey !== binding.accountKey);
    return followUpView.parse({ ...base, lastSuccessAt: fields?.lastSuccessAt ?? null,
      nextAt: waiting ? fields?.nextCheckAt ?? null : null,
      account: { label: fields?.accountLabel ?? binding?.accountLabel ?? null, revision: binding?.serviceRevision ?? null,
        available: !!binding && !connector.demo && !mismatch && permissionMode === 'allow', permission: permissionMode, mismatch } });
  }

  list(snapshot: Snapshot) {
    const now = Date.now();
    return this.#q.all(viewFields.extend({ data: z.string() }), `SELECT f.data, ${viewColumns} FROM follow_ups f ${currentRound}`)
      .map(fields => this.#project(row.parse(fields), fields, snapshot, now));
  }

  #start(item: FollowUp, revision: string | undefined, snapshot: Snapshot, now: number) {
    const previous = this.#round(item);
    let scheduleId: string | null = null;
    let watchId: string | null = null;
    const dueAt = nextDue(item, now);
    if (item.source.kind === 'check_in') {
      if (revision) conflict();
      if (!dueAt) throw new HttpError(400, '请选择未来的执行时间。');
      scheduleId = this.#plans.create({ ...checkInPlan(item), period: { kind: 'once', at: dueAt } }, { now }).id;
    } else {
      const conn = snapshot(watchServiceForRule(item.source));
      if (!revision || !conn.binding) conflict();
      const prior = previous?.watchId ? this.#watches.get(previous.watchId) : undefined;
      if (prior && (prior.subject !== conn.binding.subject || prior.accountKey !== conn.binding.accountKey)) conflict();
      const watch = this.#watches.create(watchPlan(item), { now });
      watchId = watch.id;
      this.#watches.enable(watch.id, watch.version, revision, conn, now);
      if (previous?.watchId) {
        // Carry the last confirmed baseline into the new lease, but force a fresh read.
        this.#db.prepare('UPDATE watch_state SET baseline=(SELECT baseline FROM watch_state WHERE watchId=?) WHERE watchId=?')
          .run(previous.watchId, watchId);
      }
    }
    item.round++;
    this.#db.prepare('INSERT INTO follow_up_rounds VALUES(?,?,?,?,?,?)')
      .run(item.id, item.round, scheduleId, watchId, dueAt, revision ?? null);
    item.phase = 'waiting';
    item.canContinue = false;
    item.status = 'active';
  }

  delete(id: string, cmd: Command) {
    this.#tx(() => {
      const hash = createHash('sha256').update(JSON.stringify([id, 'delete', cmd])).digest('hex');
      const old = this.#db.prepare('SELECT hash FROM follow_up_requests WHERE key=?').get(cmd.key);
      if (old) {
        if (old.hash !== hash) conflict();
        return;
      }
      const item = this.get(id);
      if (item.version !== cmd.expectedVersion || !['pending', 'completed', 'cancelled'].includes(item.status)) conflict();
      this.#delete(id);
      // Retain a tombstone for a lost delete response, without retaining the goal.
      this.#db.prepare('INSERT INTO follow_up_requests VALUES(?,?,?,NULL)').run(cmd.key, hash, id);
    });
  }

  change(id: string, action: Action, cmd: Command, snapshot: Snapshot, now = Date.now()) {
    return this.#request(cmd.key, [id, action, cmd], () => {
      const item = this.get(id);
      if (item.version !== cmd.expectedVersion) conflict();
      const terminal = item.status === 'completed' || item.status === 'cancelled';
      if (terminal) conflict();
      const round = this.#round(item);
      const watch = round?.watchId ? required(this.#watches.get(round.watchId)) : undefined;
      const plan = round?.scheduleId ? required(this.#plans.get(round.scheduleId)) : undefined;
      if (action === 'continue') {
        item.source = continueSource(item, cmd.deadlineAt, now);
        this.#start(item, cmd.serviceRevision, snapshot, now);
      } else if (action === 'enable') {
        if (item.status === 'active') conflict();
        if (item.status === 'pending') this.#start(item, cmd.serviceRevision, snapshot, now);
        else if (item.phase === 'waiting') {
          if (watch) {
            if (!cmd.serviceRevision) conflict();
            this.#watches.enable(watch.id, watch.version, cmd.serviceRevision, snapshot(watchServiceForRule(watch.input.rule)), now);
            this.#db.prepare('UPDATE follow_up_rounds SET serviceRevision=? WHERE watchId=?').run(cmd.serviceRevision, watch.id);
          } else if (plan && round?.dueAt) {
            this.#plans.save({ ...plan, enabled: true, status: 'active', nextRunAt: round.dueAt, updatedAt: now, version: plan.version + 1 });
          } else conflict();
        }
        item.status = 'active';
      } else {
        if (action === 'pause' && item.status !== 'active') conflict();
        if (action === 'complete' && item.status === 'pending') conflict();
        if (item.phase === 'waiting') {
          if (watch) {
            if (action === 'pause') this.#watches.pause(watch.id, watch.version, now);
            else this.#watches.cancel(watch.id, watch.version, now);
          }
          if (plan) this.#plans.save({ ...plan, enabled: false, nextRunAt: null,
            status: action === 'pause' ? 'paused' : 'cancelled', version: plan.version + 1, updatedAt: now });
        }
        item.status = action === 'pause' ? 'paused' : action === 'complete' ? 'completed' : 'cancelled';
        if (action !== 'pause') { item.phase = null; item.canContinue = false; }
      }
      if (action === 'complete' || action === 'continue' || action === 'cancel') {
        // A decision acknowledges earlier notifications even if it came from Automations.
        this.#db.prepare('UPDATE follow_up_events SET read=1 WHERE followUpId=? AND sourceKey IS NOT NULL').run(id);
        this.#db.prepare('DELETE FROM deliveries WHERE event IN (SELECT id FROM follow_up_events WHERE followUpId=?)').run(id);
      }
      item.version++;
      item.updatedAt = now;
      this.#save(item);
      this.#event(item, action, '', cmd.note);
      return item;
    });
  }

  #delete(id: string) {
    const rounds = this.#q.all(roundRow, 'SELECT * FROM follow_up_rounds WHERE followUpId=?', id);
    this.#db.prepare('DELETE FROM deliveries WHERE event IN (SELECT id FROM follow_up_events WHERE followUpId=?)').run(id);
    this.#db.prepare('DELETE FROM follow_ups WHERE id=?').run(id);
    this.#db.prepare('UPDATE follow_up_requests SET result=NULL WHERE followUpId=?').run(id);
    for (const round of rounds) {
      if (round.watchId) this.#watches.delete(round.watchId);
      if (round.scheduleId) {
        this.#db.prepare('DELETE FROM occurrences WHERE scheduleId=?').run(round.scheduleId);
        this.#plans.delete(round.scheduleId);
      }
    }
  }

  #owner(column: 'scheduleId' | 'watchId', id: string) {
    const round = this.#q.one(roundRow, `SELECT * FROM follow_up_rounds WHERE ${column}=?`, id);
    if (!round) return;
    const item = this.get(round.followUpId);
    if (item.round !== round.round || item.status !== 'active' || item.phase !== 'waiting') conflict();
    return { item, round };
  }

  currentWatch(id: string) {
    return this.#q.one(roundRow, `SELECT r.* FROM follow_up_rounds r JOIN follow_ups f ON r.followUpId=f.id
      WHERE f.id=? AND r.round=json_extract(f.data,'$.round')`, id)?.watchId;
  }

  deadline(watchId: string) {
    return this.#owner('watchId', watchId)?.round.dueAt;
  }

  onReminder(id: string, dueAt: number, now: number) {
    const parent = this.#owner('scheduleId', id);
    if (!parent) return false;
    const { item, round } = parent;
    if (round.dueAt !== dueAt || item.source.kind !== 'check_in') conflict();
    item.phase = 'needs_review';
    item.canContinue = true;
    item.updatedAt = now;
    item.version++;
    this.#save(item);
    this.#event(item, 'review', item.source.question || item.goal, undefined, `schedule:${id}:${dueAt}`, true);
    return true;
  }

  onWatch(id: string, now: number, input?: WatchCommitInput) {
    const parent = this.#owner('watchId', id);
    if (!parent) return false;
    const { item, round } = parent;
    if (input && input.claimed.serviceRevision !== round.serviceRevision) conflict();
    const blocked = !input || input.nextStatus === 'blocked';
    const event = input?.event;
    if (!blocked && !event && input?.nextStatus !== 'completed') return true;
    const kind = blocked ? 'blocked' : event?.kind === 'degraded' ? 'degraded' : 'review';
    if (kind === 'blocked') item.status = 'blocked';
    if (kind === 'review') {
      item.phase = 'needs_review';
      item.canContinue = item.source.kind !== 'calendar.event_time' || !input?.statusReason;
    }
    item.version++;
    item.updatedAt = now;
    this.#save(item);
    const summary = event?.delta.summary ?? (blocked ? '跟进已阻塞，请检查连接和权限。' : '日程已结束，请确认进展。');
    const key = input ? `watch:${id}:${input.claimed.watch.generation}:${input.claimed.state.sequence + 1}`
      : `blocked:${id}:${item.version}`;
    this.#event(item, kind, summary, undefined, key, kind !== 'degraded');
    return true;
  }

  history(id: string, before: number = Number.MAX_SAFE_INTEGER) {
    this.get(id);
    const items = this.#q.all(followUpEvent,
      'SELECT * FROM follow_up_events WHERE followUpId=? AND sequence<? ORDER BY sequence DESC LIMIT 51', id, before);
    const nextCursor = items.length > 50 ? String(items[49]!.sequence) : null;
    return { items: items.slice(0, 50), nextCursor };
  }

  inbox(snapshot?: Snapshot, ids?: readonly string[]): FollowUpInbox[] {
    const events = this.#q.all(followUpEvent.extend({ ...viewFields.shape, read: z.number(), data: z.string() }),
      `SELECT e.*, f.data, ${viewColumns} FROM follow_up_events e JOIN follow_ups f ON e.followUpId=f.id ${currentRound}
        WHERE sourceKey IS NOT NULL ${ids === undefined ? 'ORDER BY e.time DESC LIMIT 200' : 'AND e.id IN (SELECT value FROM json_each(?))'}`,
      ...(ids === undefined ? [] : [JSON.stringify(ids)]));
    return events.map(e => {
      const item = row.parse(e);
      return { id: e.id, kind: 'follow_up', title: item.goal, body: e.summary, time: e.time, dueAt: e.dueAt,
        followUpId: item.id, round: e.round, runId: null, approvalId: null, read: !!e.read,
        current: snapshot && item.round === e.round && e.kind === 'review' && item.status === 'active' && item.phase === 'needs_review'
          ? this.#project(item, e, snapshot, Date.now()) : null };
    });
  }

  *exportRecords() {
    for (const r of this.#db.prepare('SELECT * FROM follow_ups').iterate()) yield { kind: 'followUp', value: row.parse(r) };
    for (const r of this.#db.prepare('SELECT * FROM follow_up_rounds').iterate()) yield { kind: 'followUpRound', value: roundRow.omit({ serviceRevision: true }).parse(r) };
    for (const r of this.#db.prepare('SELECT * FROM follow_up_events').iterate()) yield { kind: 'followUpEvent', value: followUpEvent.parse(r) };
  }

  static quarantineBackup(db: DatabaseSync, now = Date.now()) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='follow_ups'").get()) return;
    db.prepare(`UPDATE schedules SET data=json_set(data,'$.enabled',json('false'),'$.status','paused','$.nextRunAt',NULL,
      '$.updatedAt',?,'$.version',json_extract(data,'$.version')+1)
      WHERE nextRunAt IS NOT NULL AND id IN (SELECT scheduleId FROM follow_up_rounds)`).run(now);
    db.prepare(`UPDATE follow_ups SET data=json_set(data,'$.status','paused','$.updatedAt',?,
      '$.version',json_extract(data,'$.version')+1)
      WHERE json_extract(data,'$.status')='active' AND json_extract(data,'$.phase')='waiting'`).run(now);
  }
}
