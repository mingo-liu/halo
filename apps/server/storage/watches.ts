import { sqlBoolean, sqliteQueries } from './sqlite-helpers.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import {
  watchEvent,
  watchEventDelta,
  watchEventKind,
  watchInboxItem,
  watchInput,
  watchProviderForService,
  watchProviderId,
  watchServiceForRule,
  watchSourceUrl,
  watchStatus,
  watchView,
} from '../../../packages/contracts/watches.ts';
import type {
  WatchEvent,
  WatchEventDelta,
  WatchEventKind,
  WatchInboxItem,
  WatchInput,
  WatchProviderId,
  WatchRule,
  WatchServiceId,
  WatchView,
} from '../../../packages/contracts/watches.ts';
import type { PermissionMode } from '../../../packages/contracts/permissions.ts';
import { HttpError, required } from '../errors.ts';
import { localAt } from '../schedules.ts';
import { Temporal } from '@js-temporal/polyfill';

export const MAX_ACTIVE_WATCHES = 50;
const DAY_MS = 86_400_000;
const DEFAULT_READ_RETENTION_MS = 90 * DAY_MS;
const DEFAULT_TOMBSTONE_RETENTION_MS = 7 * DAY_MS;

export const gmailBaselineSchema = z.object({
  kind: z.literal('gmail.reply'),
  anchorSentAt: z.number().int(),
  seen: z.array(z.string()).max(2000).optional(),
}).strict();

export const githubBaselineSchema = z.object({
  kind: z.literal('github.issue_state'),
  resourceId: z.string().min(1),
  state: z.enum(['open', 'closed']),
  stateReason: z.string().nullable().default(null),
}).strict();

export const calendarTimedBaselineSchema = z.object({
  kind: z.literal('calendar.event_time'),
  allDay: z.literal(false),
  startMs: z.number().int(),
  endMs: z.number().int(),
  summary: z.string(),
}).strict();

export const calendarAllDayBaselineSchema = z.object({
  kind: z.literal('calendar.event_time'),
  allDay: z.literal(true),
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  endMs: z.number().int(),
  summary: z.string(),
}).strict();

export const watchBaselineSchema = z.union([
  gmailBaselineSchema,
  githubBaselineSchema,
  calendarTimedBaselineSchema,
  calendarAllDayBaselineSchema,
]);
export type WatchBaseline = z.infer<typeof watchBaselineSchema>;

const storedJson = z.string().transform((value, ctx): unknown => {
  try { return JSON.parse(value); }
  catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid stored JSON' });
    return z.NEVER;
  }
});

const storedWatchRow = z.object({
  id: z.uuid(),
  input: storedJson.pipe(watchInput),
  status: watchStatus,
  statusReason: z.string().nullable(),
  version: z.number().int().positive(),
  generation: z.number().int().positive(),
  sourceRunId: z.uuid().nullable(),
  providerId: watchProviderId.nullable(),
  accountKey: z.string().nullable(),
  subject: z.string().nullable(),
  accountLabel: z.string().nullable(),
  serviceRevision: z.uuid().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type StoredWatch = z.infer<typeof storedWatchRow>;

const storedWatchStateRow = z.object({
  watchId: z.uuid(),
  baseline: z.string().nullable().transform((value) => value === null ? null : watchBaselineSchema.parse(JSON.parse(value))),
  etag: z.string().nullable(),
  sequence: z.number().int().nonnegative(),
  nextCheckAt: z.number().int().nullable(),
  lastAttemptAt: z.number().int().nullable(),
  lastSuccessAt: z.number().int().nullable(),
  pausedAt: z.number().int().nullable(),
  failureCount: z.number().int().nonnegative(),
  degradedNotified: sqlBoolean,
  cooldownSince: z.number().int().nullable(),
  errorCode: z.string().nullable(),
  leaseId: z.uuid().nullable(),
  leaseUntil: z.number().int().nullable(),
});
export type StoredWatchState = z.infer<typeof storedWatchStateRow>;

const storedWatchEventRow = z.object({
  id: z.uuid(),
  watchId: z.uuid(),
  generation: z.number().int().positive(),
  sequence: z.number().int().positive(),
  kind: watchEventKind,
  delta: storedJson.pipe(watchEventDelta),
  observedAt: z.number().int(),
  sourceAt: z.number().int().nullable(),
  read: sqlBoolean,
});

const eventKey = storedWatchEventRow.pick({ observedAt: true, id: true });

type WatchTable = 'watches' | 'watch_events';
function readWatchRow<T>(schema: z.ZodType<T>, raw: unknown, table: WatchTable, strict: true): T;
function readWatchRow<T>(schema: z.ZodType<T>, raw: unknown, table: WatchTable): T | undefined;
function readWatchRow<T>(schema: z.ZodType<T>, raw: unknown, table: WatchTable, strict = false): T | undefined {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const id = z.object({ id: z.uuid() }).safeParse(raw).data?.id ?? 'unknown';
  const message = `Invalid record in ${table} (id ${id})`;
  if (strict) throw new Error(message);
  process.emitWarning(message, { code: 'HALO_INVALID_WATCH_ROW' });
  return undefined;
}

const requestRow = z.object({
  key: z.uuid(),
  inputHash: z.string(),
  watchId: z.uuid(),
  result: z.string().nullable(),
  createdAt: z.number().int(),
  deletedAt: z.number().int().nullable(),
});

const cooldownRow = z.object({
  providerId: watchProviderId,
  accountKey: z.string(),
  serviceId: z.enum(['gmail', 'github', 'calendar']),
  retryAfterAt: z.number().int(),
  updatedAt: z.number().int(),
});

export type WatchConnectorBinding = {
  providerId: WatchProviderId;
  accountKey: string;
  subject: string;
  accountLabel: string;
  serviceRevision: string;
};

export type WatchConnectorSnapshot = {
  permissionMode: PermissionMode;
  binding: WatchConnectorBinding | null;
  demo?: boolean;
};

export type ClaimedWatch = {
  watch: StoredWatch;
  state: StoredWatchState;
  serviceId: WatchServiceId;
  providerId: WatchProviderId;
  accountKey: string;
  subject: string;
  serviceRevision: string;
  leaseId: string;
  startedAt: number;
};

export type WatchCommitEvent = {
  kind: WatchEventKind;
  delta: WatchEventDelta;
  observedAt: number;
  sourceAt: number | null;
  enqueuePush: boolean;
};

export type WatchCommitInput = {
  claimed: ClaimedWatch;
  now: number;
  connector: WatchConnectorSnapshot;
  nextStatus?: 'active' | 'blocked' | 'completed';
  statusReason?: string | null;
  baseline: WatchBaseline | null;
  etag: string | null;
  nextCheckAt: number | null;
  lastSuccessAt: number | null;
  clearPausedAt?: boolean;
  failureCount: number;
  degradedNotified: boolean;
  cooldownSince: number | null;
  errorCode: string | null;
  cooldownUntil?: number | null;
  event?: WatchCommitEvent | null;
};

type Tx = <T>(work: () => T) => T;

export function installWatches(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watches (
      id TEXT PRIMARY KEY,
      input TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'paused', 'blocked', 'completed', 'cancelled')),
      statusReason TEXT,
      version INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      sourceRunId TEXT,
      providerId TEXT,
      accountKey TEXT,
      subject TEXT,
      accountLabel TEXT,
      serviceRevision TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS watch_state (
      watchId TEXT PRIMARY KEY,
      baseline TEXT,
      etag TEXT,
      sequence INTEGER NOT NULL DEFAULT 0,
      nextCheckAt INTEGER,
      lastAttemptAt INTEGER,
      lastSuccessAt INTEGER,
      pausedAt INTEGER,
      failureCount INTEGER NOT NULL DEFAULT 0,
      degradedNotified INTEGER NOT NULL DEFAULT 0,
      cooldownSince INTEGER,
      errorCode TEXT,
      leaseId TEXT,
      leaseUntil INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watch_state_due ON watch_state(nextCheckAt, watchId) WHERE nextCheckAt IS NOT NULL;

    CREATE TABLE IF NOT EXISTS watch_events (
      id TEXT PRIMARY KEY,
      watchId TEXT NOT NULL,
      generation INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      kind TEXT NOT NULL,
      delta TEXT NOT NULL,
      observedAt INTEGER NOT NULL,
      sourceAt INTEGER,
      read INTEGER NOT NULL DEFAULT 0,
      UNIQUE(watchId, generation, sequence)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watch_events_watch ON watch_events(watchId, observedAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS watch_events_inbox ON watch_events(observedAt DESC, id DESC);

    CREATE TABLE IF NOT EXISTS watch_cooldowns (
      providerId TEXT NOT NULL,
      accountKey TEXT NOT NULL,
      serviceId TEXT NOT NULL,
      retryAfterAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (providerId, accountKey, serviceId)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS watch_requests (
      key TEXT PRIMARY KEY,
      inputHash TEXT NOT NULL,
      watchId TEXT NOT NULL,
      result TEXT,
      createdAt INTEGER NOT NULL,
      deletedAt INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watch_requests_watch ON watch_requests(watchId);
  `);
}

function canonicalRuleKey(rule: WatchRule): string {
  switch (rule.kind) {
    case 'gmail.reply':
      return JSON.stringify({
        kind: rule.kind,
        threadId: rule.threadId,
        sentMessageId: rule.sentMessageId,
        from: rule.from ?? null,
        deadlineAt: rule.deadlineAt ?? null,
      });
    case 'github.issue_state':
      return JSON.stringify({
        kind: rule.kind,
        owner: rule.owner,
        repository: rule.repository,
        number: rule.number,
      });
    case 'calendar.event_time':
      return JSON.stringify({
        kind: rule.kind,
        calendarId: rule.calendarId,
        eventId: rule.eventId,
      });
  }
}

function canonicalInputHash(input: WatchInput): string {
  return createHash('sha256').update(JSON.stringify({
    title: input.title,
    timezone: input.timezone,
    intervalMinutes: input.intervalMinutes,
    rule: canonicalRuleKey(input.rule),
  })).digest('hex');
}

function ruleKindForService(serviceId: string): WatchRule['kind'] | null {
  switch (serviceId) {
    case 'gmail': return 'gmail.reply';
    case 'github': return 'github.issue_state';
    case 'calendar': return 'calendar.event_time';
    default: return null;
  }
}

export function allDayEndInstant(endDate: string, timezone: string): number {
  const plain = Temporal.PlainDate.from(endDate).toPlainDateTime(Temporal.PlainTime.from('00:00:00'));
  return plain.toZonedDateTime(timezone, { disambiguation: 'compatible' }).epochMilliseconds;
}

export function formatWatchInstant(ms: number, timezone: string): string {
  return localAt(ms, timezone).toPlainDateTime().toString({ smallestUnit: 'minute' }).replace('T', ' ');
}

export class Watches {
  readonly #db: DatabaseSync;
  readonly #one;
  readonly #tx: Tx;
  readonly #queuePush: (eventId: string) => void;

  readonly #follow: (id: string, now: number, input?: WatchCommitInput) => boolean;

  constructor(db: DatabaseSync, tx: Tx, queuePush: (eventId: string) => void,
    follow: (id: string, now: number, input?: WatchCommitInput) => boolean = () => false) {
    this.#follow = follow;
    this.#db = db;
    this.#one = sqliteQueries(db).one;
    this.#tx = tx;
    this.#queuePush = queuePush;
  }

  count(): number {
    const row = this.#db.prepare('SELECT count(*) AS value FROM watches').get();
    return z.object({ value: z.number().int().nonnegative() }).parse(row).value;
  }

  activeCount(): number {
    const row = this.#db.prepare("SELECT count(*) AS value FROM watches WHERE status = 'active'").get();
    return z.object({ value: z.number().int().nonnegative() }).parse(row).value;
  }

  get(id: string): StoredWatch | undefined {
    return this.#one(storedWatchRow, 'SELECT * FROM watches WHERE id = ?', id);
  }

  requirePublic(id: string) {
    if (this.#db.prepare('SELECT 1 FROM follow_up_rounds WHERE watchId=?').get(id)) {
      throw new HttpError(404, '找不到该关注规则。');
    }
    return id;
  }

  getState(watchId: string): StoredWatchState | undefined {
    return this.#one(storedWatchStateRow, 'SELECT * FROM watch_state WHERE watchId = ?', watchId);
  }

  listRaw(): StoredWatch[] {
    const rows = this.#db.prepare('SELECT * FROM watches WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE watchId=watches.id) ORDER BY createdAt DESC, id DESC').all();
    const items: StoredWatch[] = [];
    for (const raw of rows) {
      const watch = readWatchRow(storedWatchRow, raw, 'watches');
      if (watch) items.push(watch);
    }
    return items;
  }

  getCooldown(providerId: WatchProviderId, accountKey: string, serviceId: WatchServiceId): number | null {
    const row = this.#one(
      cooldownRow,
      'SELECT * FROM watch_cooldowns WHERE providerId = ? AND accountKey = ? AND serviceId = ?',
      providerId,
      accountKey,
      serviceId,
    );
    return row?.retryAfterAt ?? null;
  }

  setCooldown(providerId: WatchProviderId, accountKey: string, serviceId: WatchServiceId, retryAfterAt: number, now = Date.now()): void {
    this.#db.prepare(`
      INSERT INTO watch_cooldowns (providerId, accountKey, serviceId, retryAfterAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(providerId, accountKey, serviceId) DO UPDATE SET
        retryAfterAt = MAX(watch_cooldowns.retryAfterAt, excluded.retryAfterAt),
        updatedAt = excluded.updatedAt
    `).run(providerId, accountKey, serviceId, retryAfterAt, now);
  }

  create(
    rawInput: WatchInput,
    options: { key?: string; sourceRunId?: string; now?: number; id?: string } = {},
  ): StoredWatch {
    return this.#tx(() => {
      const now = options.now ?? Date.now();
      const input = watchInput.parse(rawInput);
      const hash = canonicalInputHash(input);
      if (options.key) {
        const previous = this.#one(requestRow, 'SELECT * FROM watch_requests WHERE key = ?', options.key);
        if (previous) {
          if (previous.inputHash !== hash) throw new HttpError(409, '请求内容已改变。');
          if (previous.deletedAt !== null) throw new HttpError(410, '该关注已被删除。');
          const existing = this.get(previous.watchId);
          if (existing) return existing;
          if (previous.result !== null) {
            return storedWatchRow.parse(JSON.parse(previous.result));
          }
          throw new HttpError(410, '该关注已被删除。');
        }
      }
      const watchId = options.id ?? randomUUID();
      if (options.id && this.get(options.id)) throw new HttpError(409, '关注规则已存在。');
      this.#db.prepare(`
        INSERT INTO watches (
          id, input, status, statusReason, version, generation, sourceRunId,
          providerId, accountKey, subject, accountLabel, serviceRevision, createdAt, updatedAt
        ) VALUES (?, ?, 'pending', NULL, 1, 1, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
      `).run(watchId, JSON.stringify(input), options.sourceRunId ?? null, now, now);
      this.#db.prepare(`
        INSERT INTO watch_state (
          watchId, baseline, etag, sequence, nextCheckAt, lastAttemptAt, lastSuccessAt,
          pausedAt, failureCount, degradedNotified, cooldownSince, errorCode, leaseId, leaseUntil
        ) VALUES (?, NULL, NULL, 0, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, NULL)
      `).run(watchId);
      const created = required(this.get(watchId));
      if (options.key) {
        const snapshot = this.#db.prepare('SELECT * FROM watches WHERE id = ?').get(watchId);
        this.#db.prepare(`
          INSERT INTO watch_requests (key, inputHash, watchId, result, createdAt, deletedAt)
          VALUES (?, ?, ?, ?, ?, NULL)
        `).run(options.key, hash, watchId, JSON.stringify(snapshot), now);
      }
      return created;
    });
  }

  update(id: string, expectedVersion: number, rawInput: WatchInput, now = Date.now()): StoredWatch {
    return this.#tx(() => {
      const old = required(this.get(id), '找不到该关注规则。');
      if (old.version !== expectedVersion) throw new HttpError(409, '关注规则已变更，请刷新后重试。');
      if (old.status === 'completed' || old.status === 'cancelled') {
        throw new HttpError(409, '已结束的关注不能编辑，请复制新建。');
      }
      const next = watchInput.parse(rawInput);
      const ruleChanged = canonicalRuleKey(old.input.rule) !== canonicalRuleKey(next.rule);
      const state = required(this.getState(id));
      if (ruleChanged) {
        this.#db.prepare(`
          UPDATE watches SET
            input = ?, status = 'pending', statusReason = NULL,
            version = version + 1, generation = generation + 1,
            providerId = NULL, accountKey = NULL, subject = NULL, accountLabel = NULL, serviceRevision = NULL,
            updatedAt = ?
          WHERE id = ? AND version = ?
        `).run(JSON.stringify(next), now, id, expectedVersion);
        this.#db.prepare(`
          UPDATE watch_state SET
            baseline = NULL, etag = NULL, nextCheckAt = NULL, pausedAt = NULL,
            failureCount = 0, degradedNotified = 0, cooldownSince = NULL, errorCode = NULL,
            leaseId = NULL, leaseUntil = NULL
          WHERE watchId = ?
        `).run(id);
        return required(this.get(id));
      }

      this.#db.prepare(`
        UPDATE watches SET input = ?, version = version + 1, updatedAt = ?
        WHERE id = ? AND version = ?
      `).run(JSON.stringify(next), now, id, expectedVersion);

      let nextBaseline = state.baseline;
      let nextCheckAt = state.nextCheckAt;
      if (nextBaseline?.kind === 'calendar.event_time' && nextBaseline.allDay && next.timezone !== old.input.timezone) {
        nextBaseline = { ...nextBaseline, endMs: allDayEndInstant(nextBaseline.endDate, next.timezone) };
      }
      if (old.status === 'active') {
        const intervalMs = next.intervalMinutes * 60_000;
        const anchor = state.lastSuccessAt ?? state.lastAttemptAt ?? now;
        let recomputed = state.nextCheckAt ?? now;
        if (next.intervalMinutes !== old.input.intervalMinutes) {
          recomputed = Math.min(recomputed, anchor + intervalMs);
        }
        if (next.rule.kind === 'gmail.reply' && next.rule.deadlineAt !== undefined) {
          recomputed = Math.min(recomputed, next.rule.deadlineAt);
        }
        if (nextBaseline?.kind === 'calendar.event_time') {
          recomputed = Math.min(recomputed, nextBaseline.endMs);
        }
        nextCheckAt = recomputed;
      }
      this.#db.prepare(`
        UPDATE watch_state SET
          baseline = ?, nextCheckAt = ?, leaseId = NULL, leaseUntil = NULL
        WHERE watchId = ?
      `).run(nextBaseline === null ? null : JSON.stringify(nextBaseline), nextCheckAt, id);
      return required(this.get(id));
    });
  }

  enable(
    id: string,
    expectedVersion: number,
    serviceRevision: string,
    connector: WatchConnectorSnapshot,
    now = Date.now(),
  ): StoredWatch {
    return this.#tx(() => {
      const old = required(this.get(id), '找不到该关注规则。');
      if (old.version !== expectedVersion) throw new HttpError(409, '关注规则已变更，请刷新后重试。');
      if (old.status === 'completed' || old.status === 'cancelled') {
        throw new HttpError(409, '已结束的关注不能重新启用，请复制新建。');
      }
      if (old.status === 'active') throw new HttpError(409, '该关注已在运行中。');
      if (connector.demo) throw new HttpError(409, '演示模式不支持启用外部持续关注。');
      if (connector.permissionMode === 'deny') throw new HttpError(403, '权限中心已禁止该服务访问。');
      if (connector.permissionMode !== 'allow') {
        throw new HttpError(409, '该服务当前为“每次询问”，请在设置中允许后才能启用持续关注。');
      }
      if (!connector.binding) throw new HttpError(409, '请先在设置中连接对应服务。');
      const expectedProvider = watchProviderForService(watchServiceForRule(old.input.rule));
      if (connector.binding.providerId !== expectedProvider) {
        throw new HttpError(409, '连接服务与关注规则不匹配。');
      }
      if (connector.binding.serviceRevision !== serviceRevision) {
        throw new HttpError(409, '连接状态已更新，请刷新确认页后重试。');
      }
      if (old.subject !== null && (old.subject !== connector.binding.subject || old.accountKey !== connector.binding.accountKey)) {
        throw new HttpError(409, '连接账号已更换，不能沿用旧目标和基线，请编辑目标后重新确认。');
      }
      if (this.activeCount() >= MAX_ACTIVE_WATCHES) {
        throw new HttpError(409, `每个工作台最多启用 ${MAX_ACTIVE_WATCHES} 条持续关注。`);
      }

      this.#db.prepare(`
        UPDATE watches SET
          status = 'active', statusReason = NULL, version = version + 1,
          providerId = ?, accountKey = ?, subject = ?, accountLabel = ?, serviceRevision = ?,
          updatedAt = ?
        WHERE id = ? AND version = ?
      `).run(
        connector.binding.providerId,
        connector.binding.accountKey,
        connector.binding.subject,
        connector.binding.accountLabel,
        connector.binding.serviceRevision,
        now,
        id,
        expectedVersion,
      );
      this.#db.prepare(`
        UPDATE watch_state SET
          nextCheckAt = ?, failureCount = 0, degradedNotified = 0,
          cooldownSince = NULL, errorCode = NULL, leaseId = NULL, leaseUntil = NULL
        WHERE watchId = ?
      `).run(now, id);
      return required(this.get(id));
    });
  }

  pause(id: string, expectedVersion: number, now = Date.now()): StoredWatch {
    return this.#tx(() => {
      const old = required(this.get(id), '找不到该关注规则。');
      if (old.version !== expectedVersion) throw new HttpError(409, '关注规则已变更，请刷新后重试。');
      if (old.status !== 'active') throw new HttpError(409, '只有运行中的关注可以暂停。');
      this.#db.prepare(`
        UPDATE watches SET status = 'paused', statusReason = 'user_paused', version = version + 1, updatedAt = ?
        WHERE id = ? AND version = ?
      `).run(now, id, expectedVersion);
      this.#db.prepare(`
        UPDATE watch_state SET nextCheckAt = NULL, pausedAt = ?, leaseId = NULL, leaseUntil = NULL
        WHERE watchId = ?
      `).run(now, id);
      return required(this.get(id));
    });
  }

  cancel(id: string, expectedVersion: number, now = Date.now()): StoredWatch {
    return this.#tx(() => {
      const old = required(this.get(id), '找不到该关注规则。');
      if (old.version !== expectedVersion) throw new HttpError(409, '关注规则已变更，请刷新后重试。');
      if (old.status === 'completed' || old.status === 'cancelled') {
        throw new HttpError(409, '该关注已经结束。');
      }
      this.#db.prepare(`
        UPDATE watches SET status = 'cancelled', statusReason = 'user_cancelled', version = version + 1, updatedAt = ?
        WHERE id = ? AND version = ?
      `).run(now, id, expectedVersion);
      this.#db.prepare(`
        UPDATE watch_state SET nextCheckAt = NULL, leaseId = NULL, leaseUntil = NULL
        WHERE watchId = ?
      `).run(id);
      return required(this.get(id));
    });
  }

  requestCheck(id: string, now = Date.now()): { watch: StoredWatch; inFlight: boolean; cooldownUntil: number | null } {
    return this.#tx(() => {
      const watch = required(this.get(id), '找不到该关注规则。');
      if (watch.status !== 'active') throw new HttpError(409, '只有运行中的关注可以立即检查。');
      const state = required(this.getState(id));
      const serviceId = watchServiceForRule(watch.input.rule);
      const cooldownUntil = watch.providerId && watch.accountKey
        ? this.getCooldown(watch.providerId, watch.accountKey, serviceId)
        : null;
      const activeCooldown = cooldownUntil !== null && cooldownUntil > now ? cooldownUntil : null;
      if (state.leaseId !== null && state.leaseUntil !== null && state.leaseUntil > now) {
        return { watch, inFlight: true, cooldownUntil: activeCooldown };
      }
      const next = activeCooldown ?? Math.min(state.nextCheckAt ?? now, now);
      this.#db.prepare('UPDATE watch_state SET nextCheckAt = ? WHERE watchId = ?').run(next, id);
      return { watch: required(this.get(id)), inFlight: false, cooldownUntil: activeCooldown };
    });
  }

  delete(id: string, now = Date.now()): void {
    this.#tx(() => {
      const watch = required(this.get(id), '找不到该关注规则。');
      if (watch.status !== 'pending' && watch.status !== 'completed' && watch.status !== 'cancelled') {
        throw new HttpError(409, '请先取消关注，再删除记录。');
      }
      this.#db.prepare('DELETE FROM deliveries WHERE event IN (SELECT id FROM watch_events WHERE watchId = ?)').run(id);
      this.#db.prepare('DELETE FROM watch_events WHERE watchId = ?').run(id);
      this.#db.prepare('DELETE FROM watch_state WHERE watchId = ?').run(id);
      this.#db.prepare('DELETE FROM watches WHERE id = ?').run(id);
      this.#db.prepare('UPDATE watch_requests SET result = NULL, deletedAt = ? WHERE watchId = ?').run(now, id);
    });
  }

  blockByService(serviceId: string, reason: string, now = Date.now()): string[] {
    const kind = ruleKindForService(serviceId);
    if (!kind) return [];
    return this.#tx(() => {
      const rows = z.object({ id: z.uuid() }).array().parse(
        this.#db.prepare(`
          SELECT id FROM watches
          WHERE status = 'active' AND json_extract(input, '$.rule.kind') = ?
        `).all(kind),
      );
      for (const { id } of rows) {
        this.#follow(id, now);
        this.#db.prepare(`
          UPDATE watches SET status = 'blocked', statusReason = ?, version = version + 1, updatedAt = ?
          WHERE id = ? AND status = 'active'
        `).run(reason, now, id);
        this.#db.prepare(`
          UPDATE watch_state SET nextCheckAt = NULL, leaseId = NULL, leaseUntil = NULL
          WHERE watchId = ?
        `).run(id);
      }
      return rows.map((row) => row.id);
    });
  }

  claimDue(options: {
    now: number;
    leaseMs: number;
    busySlots: ReadonlySet<string>;
    maxClaims: number;
  }): ClaimedWatch[] {
    if (options.maxClaims <= 0) return [];
    return this.#tx(() => {
      const candidates = this.#db.prepare(`
        SELECT w.*, s.watchId AS stateWatchId
        FROM watches w
        JOIN watch_state s ON s.watchId = w.id
        WHERE w.status = 'active'
          AND s.nextCheckAt IS NOT NULL
          AND s.nextCheckAt <= ?
          AND (s.leaseId IS NULL OR s.leaseUntil <= ?)
        ORDER BY s.nextCheckAt ASC, w.id ASC
        LIMIT 50
      `).all(options.now, options.now);

      const claimed: ClaimedWatch[] = [];
      const localBusy = new Set(options.busySlots);

      for (const raw of candidates) {
        if (claimed.length >= options.maxClaims) break;
        const watch = readWatchRow(storedWatchRow, raw, 'watches');
        if (!watch) continue;
        if (!watch.providerId || !watch.accountKey || !watch.subject || !watch.serviceRevision) continue;
        const serviceId = watchServiceForRule(watch.input.rule);
        const slot = `${watch.providerId}:${watch.accountKey}:${serviceId}`;
        if (localBusy.has(slot)) continue;
        const cooldownUntil = this.getCooldown(watch.providerId, watch.accountKey, serviceId);
        if (cooldownUntil !== null && cooldownUntil > options.now) continue;

        const state = this.getState(watch.id);
        if (!state) continue;
        const leaseId = randomUUID();
        const result = this.#db.prepare(`
          UPDATE watch_state SET leaseId = ?, leaseUntil = ?, lastAttemptAt = ?
          WHERE watchId = ? AND (leaseId IS NULL OR leaseUntil <= ?)
        `).run(leaseId, options.now + options.leaseMs, options.now, watch.id, options.now);
        if (result.changes !== 1) continue;

        localBusy.add(slot);
        const updatedState = required(this.getState(watch.id));
        claimed.push({
          watch,
          state: updatedState,
          serviceId,
          providerId: watch.providerId,
          accountKey: watch.accountKey,
          subject: watch.subject,
          serviceRevision: watch.serviceRevision,
          leaseId,
          startedAt: options.now,
        });
      }
      return claimed;
    });
  }

  releaseLease(claimed: ClaimedWatch): boolean {
    const result = this.#db.prepare('UPDATE watch_state SET leaseId = NULL, leaseUntil = NULL WHERE watchId = ? AND leaseId = ?')
      .run(claimed.watch.id, claimed.leaseId);
    return result.changes === 1;
  }

  commitCheck(input: WatchCommitInput): { committed: boolean; stale: boolean; event: WatchEvent | null } {
    return this.#tx(() => {
      const current = this.get(input.claimed.watch.id);
      const state = current ? this.getState(current.id) : undefined;
      if (
        !current || !state
        || current.status !== 'active'
        || current.version !== input.claimed.watch.version
        || current.generation !== input.claimed.watch.generation
        || state.leaseId !== input.claimed.leaseId
        || state.sequence !== input.claimed.state.sequence
        || current.providerId !== input.claimed.providerId
        || current.accountKey !== input.claimed.accountKey
        || current.subject !== input.claimed.subject
        || current.serviceRevision !== input.claimed.serviceRevision
      ) {
        return { committed: false, stale: true, event: null };
      }

      if (
        input.connector.permissionMode !== 'allow'
        || !input.connector.binding
        || input.connector.binding.providerId !== input.claimed.providerId
        || input.connector.binding.accountKey !== input.claimed.accountKey
        || input.connector.binding.subject !== input.claimed.subject
        || input.connector.binding.serviceRevision !== input.claimed.serviceRevision
      ) {
        return { committed: false, stale: true, event: null };
      }

      let createdEvent: WatchEvent | null = null;
      let nextSequence = state.sequence;
      const owned = this.#follow(current.id, input.now, input);
      if (owned && input.event) nextSequence++;
      if (!owned && input.event) {
        nextSequence += 1;
        const eventId = randomUUID();
        const delta = watchEventDelta.parse(input.event.delta);
        this.#db.prepare(`
          INSERT INTO watch_events (id, watchId, generation, sequence, kind, delta, observedAt, sourceAt, read)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
        `).run(
          eventId,
          current.id,
          current.generation,
          nextSequence,
          input.event.kind,
          JSON.stringify(delta),
          input.event.observedAt,
          input.event.sourceAt,
        );
        if (input.event.enqueuePush) {
          this.#queuePush(eventId);
        }
        createdEvent = watchEvent.parse({
          id: eventId,
          watchId: current.id,
          generation: current.generation,
          sequence: nextSequence,
          kind: input.event.kind,
          delta,
          observedAt: input.event.observedAt,
          sourceAt: input.event.sourceAt,
          read: false,
        });
      }

      const nextStatus = input.nextStatus ?? 'active';
      const nextCheckAt = nextStatus === 'active' ? input.nextCheckAt : null;
      const nextPausedAt = input.clearPausedAt ? null : state.pausedAt;
      const serializedBaseline = input.baseline === null ? null : JSON.stringify(watchBaselineSchema.parse(input.baseline));

      this.#db.prepare(`
        UPDATE watch_state SET
          baseline = ?, etag = ?, sequence = ?, nextCheckAt = ?,
          lastSuccessAt = ?, pausedAt = ?, failureCount = ?, degradedNotified = ?,
          cooldownSince = ?, errorCode = ?, leaseId = NULL, leaseUntil = NULL
        WHERE watchId = ? AND leaseId = ?
      `).run(
        serializedBaseline,
        input.etag,
        nextSequence,
        nextCheckAt,
        input.lastSuccessAt,
        nextPausedAt,
        input.failureCount,
        Number(input.degradedNotified),
        input.cooldownSince,
        input.errorCode,
        current.id,
        input.claimed.leaseId,
      );

      if (nextStatus !== 'active') {
        this.#db.prepare(`
          UPDATE watches SET status = ?, statusReason = ?, version = version + 1, updatedAt = ?
          WHERE id = ? AND version = ?
        `).run(nextStatus, input.statusReason ?? null, input.now, current.id, current.version);
      }

      if (input.cooldownUntil !== undefined && input.cooldownUntil !== null && input.cooldownUntil > input.now) {
        this.setCooldown(input.claimed.providerId, input.claimed.accountKey, input.claimed.serviceId, input.cooldownUntil, input.now);
      }

      return { committed: true, stale: false, event: createdEvent };
    });
  }

  latestEvent(watchId: string): WatchEvent | null {
    const raw = this.#db.prepare(
      'SELECT * FROM watch_events WHERE watchId = ? ORDER BY observedAt DESC, id DESC LIMIT 1',
    ).get(watchId);
    if (!raw) return null;
    return readWatchRow(storedWatchEventRow, raw, 'watch_events') ?? null;
  }

  listEvents(watchId: string, options: { cursor?: string; limit?: number } = {}): { items: WatchEvent[]; nextCursor: string | null } {
    this.requirePublic(watchId);
    required(this.get(watchId), '找不到该关注规则。');
    const limit = Math.min(100, Math.max(1, options.limit ?? 30));
    const bindings: SQLInputValue[] = [watchId];
    let boundary = '';
    if (options.cursor) {
      const split = options.cursor.indexOf(':');
      const observedAt = split > 0 ? Number(options.cursor.slice(0, split)) : Number.NaN;
      const cursorId = split > 0 ? options.cursor.slice(split + 1) : '';
      if (!Number.isSafeInteger(observedAt) || !z.uuid().safeParse(cursorId).success) {
        throw new HttpError(400, '分页游标无效。');
      }
      boundary = 'AND (observedAt, id) < (?, ?)';
      bindings.push(observedAt, cursorId);
    }
    const rows = this.#db.prepare(`
      SELECT * FROM watch_events WHERE watchId = ? ${boundary}
      ORDER BY observedAt DESC, id DESC
    `).iterate(...bindings);
    const items: WatchEvent[] = [];
    let count = 0;
    let cursor: string | null = null;
    for (const raw of rows) {
      if (count === limit) return { items, nextCursor: cursor };
      const event = readWatchRow(storedWatchEventRow, raw, 'watch_events');
      if (event) items.push(event);
      // Corrupt payloads still advance the page. Never issue a cursor the next request cannot parse.
      const key = event ?? eventKey.safeParse(raw).data;
      if (!key) continue;
      cursor = `${key.observedAt}:${key.id}`;
      count += 1;
    }
    return { items, nextCursor: null };
  }

  listInboxItems(selection: number | readonly string[] = 200): WatchInboxItem[] {
    const rows = typeof selection === 'number'
      ? this.#db.prepare('SELECT * FROM watch_events ORDER BY observedAt DESC, id DESC LIMIT ?').all(selection)
      : this.#db.prepare('SELECT * FROM watch_events WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(selection));
    const items: WatchInboxItem[] = [];
    for (const raw of rows) {
      const event = readWatchRow(storedWatchEventRow, raw, 'watch_events');
      if (!event) continue;
      items.push(watchInboxItem.parse({
        id: event.id,
        runId: null,
        approvalId: null,
        kind: 'watch',
        watchId: event.watchId,
        time: event.observedAt,
        sourceAt: event.sourceAt,
        read: event.read,
        title: event.delta.title,
        body: event.delta.summary,
        eventKind: event.kind,
        sourceUrl: event.delta.sourceUrl ?? null,
      }));
    }
    return items;
  }

  markRead(eventId: string): void {
    this.#db.prepare('UPDATE watch_events SET read = 1 WHERE id = ?').run(eventId);
  }

  cleanup(options: {
    now?: number;
    readRetentionMs?: number;
    tombstoneRetentionMs?: number;
    batchSize?: number;
  } = {}): { eventsRemoved: number; requestsRemoved: number; cooldownsRemoved: number } {
    const now = options.now ?? Date.now();
    const readCutoff = now - (options.readRetentionMs ?? DEFAULT_READ_RETENTION_MS);
    const tombstoneCutoff = now - (options.tombstoneRetentionMs ?? DEFAULT_TOMBSTONE_RETENTION_MS);
    const batchSize = Math.min(500, Math.max(1, options.batchSize ?? 500));
    return this.#tx(() => {
      const eventsRemoved = Number(this.#db.prepare(`
        DELETE FROM watch_events WHERE id IN (
          SELECT id FROM watch_events WHERE read = 1 AND observedAt <= ? ORDER BY observedAt ASC LIMIT ?
        )
      `).run(readCutoff, batchSize).changes);
      const requestsRemoved = Number(this.#db.prepare(`
        DELETE FROM watch_requests WHERE key IN (
          SELECT key FROM watch_requests WHERE deletedAt IS NOT NULL AND deletedAt <= ? ORDER BY deletedAt ASC LIMIT ?
        )
      `).run(tombstoneCutoff, batchSize).changes);
      const cooldownsRemoved = Number(this.#db.prepare(
        'DELETE FROM watch_cooldowns WHERE retryAfterAt <= ?',
      ).run(now).changes);
      return { eventsRemoved, requestsRemoved, cooldownsRemoved };
    });
  }

  listViews(connectors: ReadonlyMap<WatchServiceId, WatchConnectorSnapshot>, now = Date.now()): WatchView[] {
    const watches = this.listRaw();
    if (!watches.length) return [];
    const states = new Map(this.#db.prepare('SELECT * FROM watch_state').all().map((row) => [row.watchId, row]));
    const events = new Map(this.#db.prepare(`SELECT e.* FROM watches w JOIN watch_events e ON e.id = (
      SELECT id FROM watch_events WHERE watchId = w.id ORDER BY observedAt DESC, id DESC LIMIT 1
    )`).all().map((row) => [row.watchId, row]));
    const cooldowns = new Map(this.#db.prepare('SELECT * FROM watch_cooldowns WHERE retryAfterAt > ?').all(now)
      .map((row) => [JSON.stringify([row.providerId, row.accountKey, row.serviceId]), row]));
    return watches.map((watch) => {
      const service = watchServiceForRule(watch.input.rule);
      const state = states.get(watch.id);
      const event = events.get(watch.id);
      const cooldown = cooldowns.get(JSON.stringify([watch.providerId ?? watchProviderForService(service), watch.accountKey ?? 'default', service]));
      return this.#project(watch, required(connectors.get(service)), now,
        state ? storedWatchStateRow.parse(state) : undefined,
        event ? readWatchRow(storedWatchEventRow, event, 'watch_events') ?? null : null,
        cooldown ? cooldownRow.parse(cooldown).retryAfterAt : null);
    });
  }

  toView(watch: StoredWatch, connector: WatchConnectorSnapshot, now = Date.now()): WatchView {
    const service = watchServiceForRule(watch.input.rule);
    return this.#project(watch, connector, now, this.getState(watch.id), this.latestEvent(watch.id),
      this.getCooldown(watch.providerId ?? watchProviderForService(service), watch.accountKey ?? 'default', service));
  }

  #project(watch: StoredWatch, connector: WatchConnectorSnapshot, now: number,
    stored: StoredWatchState | undefined, lastEvent: WatchEvent | null, cooldownRaw: number | null): WatchView {
    const state = stored ?? {
      watchId: watch.id,
      baseline: null,
      etag: null,
      sequence: 0,
      nextCheckAt: null,
      lastAttemptAt: null,
      lastSuccessAt: null,
      pausedAt: null,
      failureCount: 0,
      degradedNotified: false,
      cooldownSince: null,
      errorCode: null,
      leaseId: null,
      leaseUntil: null,
    };
    const serviceId = watchServiceForRule(watch.input.rule);
    const cooldownUntil = cooldownRaw !== null && cooldownRaw > now ? cooldownRaw : null;
    const accountMismatch = Boolean(
      watch.subject !== null
      && connector.binding !== null
      && (watch.subject !== connector.binding.subject || watch.accountKey !== connector.binding.accountKey),
    );
    let enableBlockReason: string | null = null;
    if (watch.status === 'completed' || watch.status === 'cancelled') {
      enableBlockReason = '已结束的关注不能重新启用。';
    } else if (connector.demo) {
      enableBlockReason = '演示模式不支持启用外部持续关注。';
    } else if (connector.permissionMode === 'deny') {
      enableBlockReason = '权限中心已禁止该服务，请先调整权限。';
    } else if (connector.permissionMode !== 'allow') {
      enableBlockReason = '当前权限为“每次询问”，持续关注需要将该服务设为“允许”。';
    } else if (!connector.binding) {
      enableBlockReason = '请先在设置中连接对应服务。';
    } else if (accountMismatch) {
      enableBlockReason = '连接账号已更换，请编辑目标后重新确认。';
    }
    const canEnable = (watch.status === 'pending' || watch.status === 'paused' || watch.status === 'blocked')
      && enableBlockReason === null;

    return watchView.parse({
      id: watch.id,
      input: watch.input,
      status: watch.status,
      statusReason: watch.statusReason,
      version: watch.version,
      generation: watch.generation,
      sourceRunId: watch.sourceRunId,
      serviceId,
      providerId: watch.providerId,
      accountLabel: watch.accountLabel,
      currentAccountLabel: connector.binding?.accountLabel ?? null,
      currentServiceRevision: connector.binding?.serviceRevision ?? null,
      permissionMode: connector.permissionMode,
      canEnable,
      accountMismatch,
      enableBlockReason,
      initializing: watch.status === 'active' && state.lastSuccessAt === null && state.baseline === null,
      nextCheckAt: state.nextCheckAt,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      pausedAt: state.pausedAt,
      failureCount: state.failureCount,
      errorCode: state.errorCode,
      cooldownUntil,
      lastEvent,
      sourceUrl: watchSourceUrl(watch.input.rule),
      createdAt: watch.createdAt,
      updatedAt: watch.updatedAt,
    });
  }

  *exportRecords(): Generator<{ kind: 'watch' | 'watchEvent'; value: unknown }> {
    for (const raw of this.#db.prepare('SELECT * FROM watches WHERE NOT EXISTS (SELECT 1 FROM follow_up_rounds WHERE watchId=watches.id) ORDER BY createdAt, id').iterate()) {
      const item = readWatchRow(storedWatchRow, raw, 'watches', true);
      yield {
        kind: 'watch',
        value: {
          id: item.id,
          input: item.input,
          status: item.status,
          statusReason: item.statusReason,
          version: item.version,
          generation: item.generation,
          sourceRunId: item.sourceRunId,
          serviceId: watchServiceForRule(item.input.rule),
          accountLabel: item.accountLabel,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        },
      };
    }
    for (const raw of this.#db.prepare('SELECT * FROM watch_events ORDER BY observedAt, id').iterate()) {
      yield { kind: 'watchEvent', value: readWatchRow(storedWatchEventRow, raw, 'watch_events', true) };
    }
  }

  static quarantineBackup(db: DatabaseSync, now = Date.now()): void {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'watches'").get();
    if (!hasTable) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        UPDATE watch_state SET
          nextCheckAt = NULL, pausedAt = ?, leaseId = NULL, leaseUntil = NULL
        WHERE watchId IN (SELECT id FROM watches WHERE status = 'active')
      `).run(now);
      db.prepare(`
        UPDATE watches SET
          status = 'paused', statusReason = 'backup_restored', version = version + 1, updatedAt = ?
        WHERE status = 'active'
      `).run(now);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
}
