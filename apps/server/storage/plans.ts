import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { scheduledHistoryItem, occurrence, reminderItem, schedule, scheduleInput } from '../../../packages/contracts/index.ts';
import type { Schedule, ScheduleInput } from '../../../packages/contracts/index.ts';
import { HttpError, required } from '../errors.ts';
import { due, nextOccurrence, localAt } from '../schedules.ts';

export function installPlans(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('schedules') WHERE name='data'").get()) return;
  const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE name='schedules'").get();
  if (legacy) db.exec('ALTER TABLE schedules RENAME TO old_schedules');
  db.exec(`
    CREATE TABLE schedules(id TEXT PRIMARY KEY, data TEXT NOT NULL,
      nextRunAt INTEGER GENERATED ALWAYS AS (json_extract(data,'$.nextRunAt'))) STRICT;
    CREATE INDEX schedules_due ON schedules(nextRunAt) WHERE nextRunAt IS NOT NULL;
    CREATE TABLE occurrences(scheduleId TEXT, dueAt INTEGER, time INTEGER NOT NULL, status TEXT NOT NULL,
      runId TEXT, PRIMARY KEY(scheduleId,dueAt)) STRICT;
    CREATE TABLE reminders(id TEXT PRIMARY KEY,scheduleId TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,
      dueAt INTEGER NOT NULL,time INTEGER NOT NULL,read INTEGER DEFAULT 0,snoozeId TEXT,UNIQUE(scheduleId,dueAt)) STRICT;
    CREATE TABLE schedule_requests(key TEXT PRIMARY KEY,input TEXT NOT NULL,result TEXT NOT NULL) STRICT;
    CREATE TABLE plan_settings(name TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
    CREATE TABLE devices(endpoint TEXT PRIMARY KEY,subscription TEXT NOT NULL) STRICT;
    CREATE TABLE deliveries(event TEXT,endpoint TEXT,attempt INTEGER DEFAULT 0,retryAt INTEGER DEFAULT 0,
      PRIMARY KEY(event,endpoint)) STRICT;
  `);
  if (legacy)
    db.exec(`
    INSERT INTO schedules(id,data) SELECT id,json_object('id',id,'title',title,'prompt',prompt,'kind','agent',
      'time',time,'timezone',timezone,'period',json_object('kind',cadence,'weekday',weekday),
      'enabled',json(iif(enabled,'true','false')),'status',iif(enabled,'active','paused'),
      'version',1,'nextRunAt',nextRunAt,'lastRunAt',NULL,'createdAt',unixepoch()*1000,'updatedAt',unixepoch()*1000,'sourceRunId',NULL)
      FROM old_schedules;
    DROP TABLE old_schedules;
  `);
}

export function indexScheduleRequests(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_xinfo(schedule_requests)').all();
  if (!columns.length) return;
  if (!columns.some((column) => column.name === 'scheduleId')) {
    db.exec("ALTER TABLE schedule_requests ADD COLUMN scheduleId TEXT GENERATED ALWAYS AS (json_extract(result, '$.id')) VIRTUAL");
  }
  db.exec('CREATE INDEX IF NOT EXISTS schedule_requests_scheduleId ON schedule_requests(scheduleId)');
}

const vapidKeys = z.object({ publicKey: z.string(), privateKey: z.string() });
const pushJob = z.object({ event: z.uuid(), endpoint: z.string(), attempt: z.number(), subscription: z.string() });
const row = z.object({ data: z.string() }).transform((r) => schedule.parse(JSON.parse(r.data)));
export const reminderRow = reminderItem.extend({
  read: z.number().transform(Boolean),
  snoozed: z.number().transform(Boolean),
});
export const reminderQuery =
  "SELECT *,NULL runId,NULL approvalId,'reminder' kind,snoozeId IS NOT NULL snoozed FROM reminders";
type Tx = <T>(work: () => T) => T;
export class Plans {
  readonly #db: DatabaseSync;
  readonly #tx: Tx;
  constructor(db: DatabaseSync, tx: Tx) {
    this.#db = db;
    this.#tx = tx;
  }
  get(id: string) {
    return row.optional().parse(this.#db.prepare('SELECT data FROM schedules WHERE id=?').get(id));
  }
  publicPlan(id: string) {
    if (this.#db.prepare('SELECT 1 FROM follow_up_rounds WHERE scheduleId=?').get(id)) return undefined;
    return this.get(id);
  }
  list() {
    return row.array().parse(this.#db.prepare('SELECT data FROM schedules WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE scheduleId=schedules.id) ORDER BY nextRunAt NULLS LAST').all());
  }
  history(id: string) {
    required(this.publicPlan(id));
    return occurrence
      .array()
      .parse(this.#db.prepare('SELECT * FROM occurrences WHERE scheduleId=? ORDER BY dueAt DESC LIMIT 100').all(id));
  }
  historyWithRunStatus(id: string) {
    required(this.publicPlan(id));
    // Keep the dispatch record even if its conversation has since been deleted.
    return scheduledHistoryItem.array().parse(this.#db.prepare(`
      SELECT o.*, r.status AS runStatus FROM occurrences o
      LEFT JOIN runs r ON r.id = o.runId AND r.scheduleId = o.scheduleId
      WHERE o.scheduleId = ? ORDER BY o.dueAt DESC LIMIT 100
    `).all(id));
  }
  save(item: Schedule) {
    const value = schedule.parse(item);
    if (value.period.kind === 'once')
      value.time = localAt(value.period.at, value.timezone).toPlainTime().toString({ smallestUnit: 'minute' });
    this.#db
      .prepare('INSERT INTO schedules(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(item.id, JSON.stringify(value));
    return value;
  }
  create(
    input: ScheduleInput,
    options: { key?: string; sourceRunId?: string; pending?: boolean; id?: string; now?: number } = {},
  ) {
    return this.#tx(() => {
      const { key, now = Date.now(), pending = false } = options;
      const data = scheduleInput.parse(input);
      if (options.id && this.get(options.id)) throw new HttpError(409, '计划已存在。');
      if (key) {
        const old = this.#db.prepare('SELECT input,result FROM schedule_requests WHERE key=?').get(key);
        if (old) {
          if (old.input !== JSON.stringify(data)) throw new HttpError(409, '请求内容已改变。');
          return schedule.parse(JSON.parse(z.string().parse(old.result)));
        }
      }
      const next = nextOccurrence(data, now);
      if (next === null) throw new HttpError(400, '请选择未来的执行时间。');
      const enabled = !pending && data.enabled;
      const item = this.save({
        ...data,
        id: options.id ?? randomUUID(),
        kind: data.kind ?? 'agent',
        enabled,
        status: pending ? 'pending' : enabled ? 'active' : 'paused',
        version: 1,
        nextRunAt: enabled ? next : null,
        lastRunAt: null,
        createdAt: now,
        updatedAt: now,
        sourceRunId: options.sourceRunId ?? null,
      });
      if (key)
        this.#db
          .prepare('INSERT INTO schedule_requests(key,input,result) VALUES(?,?,?)')
          .run(key, JSON.stringify(data), JSON.stringify(item));
      return item;
    });
  }
  change(id: string, version: number, patch: Partial<ScheduleInput>, action: 'edit' | 'cancel' | 'propose' | 'enable' = 'edit') {
    return this.#tx(() => {
      const old = required(this.publicPlan(id));
      if (old.version !== version || old.status === 'completed' || old.status === 'cancelled')
        throw new HttpError(409, '计划已改变，请刷新后重试。');
      const data = scheduleInput.parse({ ...old, ...patch });
      if (data.kind !== old.kind) throw new HttpError(400, '不能修改计划类型。');
      const now = Date.now();
      const pending = action === 'propose' || (old.status === 'pending' && action !== 'enable');
      const status = action === 'cancel' ? 'cancelled' : pending ? 'pending' : data.enabled ? 'active' : 'paused';
      const same =
        old.enabled &&
        data.time === old.time &&
        data.timezone === old.timezone &&
        data.endAt === old.endAt &&
        JSON.stringify(old.period) === JSON.stringify(data.period);
      const next = status === 'active' ? (same ? old.nextRunAt : nextOccurrence(data, now)) : null;
      if (status === 'active' && next === null) throw new HttpError(400, '请选择未来的执行时间。');
      return this.save({
        ...old,
        ...data,
        kind: old.kind,
        status,
        enabled: status === 'active',
        updatedAt: now,
        version: version + 1,
        nextRunAt: next,
      });
    });
  }
  snooze(id: string, minutes: number, base = Date.now()) {
    return this.#tx(() => {
      const item = required(this.#db.prepare('SELECT * FROM reminders WHERE id=?').get(id));
      if (item.snoozeId) return required(this.get(z.string().parse(item.snoozeId)));
      const at = base + z.number().int().min(1).max(525600).parse(minutes) * 60000;
      const plan = this.create({
        kind: 'reminder',
        title: z.string().parse(item.title),
        prompt: z.string().parse(item.body),
        period: { kind: 'once', at },
        time: '00:00',
        enabled: true,
        timezone: this.get(z.string().parse(item.scheduleId))?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      this.#db.prepare('UPDATE reminders SET read=1,snoozeId=? WHERE id=?').run(plan.id, id);
      return plan;
    });
  }
  dispatch(now: number, run: (item: Schedule, at: number) => string, onReminder?: (id: string, at: number) => boolean) {
    const rows = this.#db.prepare('SELECT data FROM schedules WHERE nextRunAt<=? ORDER BY nextRunAt LIMIT 100').all(now);
    for (const raw of rows)
      this.#tx(() => {
        const item = row.parse(raw);
        const first = item.nextRunAt;
        if (!first || this.get(item.id)?.version !== item.version) return;
        const { at, next, skipped } = due(item, first, now);
        const record = this.#db.prepare('INSERT INTO occurrences VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING');
        if (first < at) record.run(item.id, first, now, 'skipped', null);
        const state = skipped ? 'skipped' : item.kind === 'agent' ? 'dispatched' : 'delivered';
        if (record.run(item.id, at, now, state, null).changes) {
          if (state === 'dispatched') {
            const runId = run(item, at);
            this.#db.prepare('UPDATE occurrences SET runId=? WHERE scheduleId=? AND dueAt=?').run(runId, item.id, at);
          } else if ((!skipped || item.period.kind === 'once') && !onReminder?.(item.id, at)) {
            const event = randomUUID();
            this.#db
              .prepare('INSERT INTO reminders(id,scheduleId,title,body,dueAt,time) VALUES(?,?,?,?,?,?)')
              .run(event, item.id, item.title, skipped ? '任务已过期，未执行。' : item.prompt, at, now);
            this.queue(event);
          }
        }
        this.save({
          ...item,
          nextRunAt: next,
          enabled: next !== null,
          status: next === null ? 'completed' : 'active',
          lastRunAt: skipped ? item.lastRunAt : at,
          version: item.version + 1,
          updatedAt: now,
        });
      });
  }
  delete(id: string) {
    this.#tx(() => {
      this.#db.prepare('DELETE FROM schedule_requests WHERE scheduleId = ?').run(id);
      this.#db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    });
  }

  vapidKeys(generate: () => z.infer<typeof vapidKeys>) {
    const saved = this.#db.prepare("SELECT value FROM plan_settings WHERE name='vapid'").get();
    if (saved) return vapidKeys.parse(JSON.parse(z.string().parse(saved.value)));
    const pair = generate();
    this.#db.prepare("INSERT INTO plan_settings VALUES('vapid',?)").run(JSON.stringify(pair));
    return pair;
  }

  subscribe(subscription: { endpoint: string; keys: { auth: string; p256dh: string } }) {
    this.#db.prepare('INSERT OR REPLACE INTO devices VALUES(?,?)').run(subscription.endpoint, JSON.stringify(subscription));
  }

  unsubscribe(endpoint: string) {
    this.#tx(() => {
      this.#db.prepare('DELETE FROM deliveries WHERE endpoint=?').run(endpoint);
      this.#db.prepare('DELETE FROM devices WHERE endpoint=?').run(endpoint);
    });
  }

  dueDeliveries(now: number) {
    return pushJob.array().parse(this.#db
      .prepare('SELECT * FROM deliveries JOIN devices USING(endpoint) WHERE retryAt<=? LIMIT 10')
      .all(now));
  }

  deferDelivery(event: string, endpoint: string, retryAt: number) {
    this.#db.prepare('UPDATE deliveries SET attempt=attempt+1,retryAt=? WHERE event=? AND endpoint=?').run(retryAt, event, endpoint);
  }

  removeDelivery(event: string, endpoint: string) {
    this.#db.prepare('DELETE FROM deliveries WHERE event=? AND endpoint=?').run(event, endpoint);
  }

  queue(event: string) {
    this.#db.prepare('INSERT OR IGNORE INTO deliveries(event,endpoint) SELECT ?,endpoint FROM devices').run(event);
  }
}
