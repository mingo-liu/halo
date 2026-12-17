import { z } from 'zod';
import { permissionMode } from './permissions.ts';

const uuid = z.uuid();
const maxTimestamp = 253402300799999;

export const watchTimezone = z.string().trim().min(1).max(100).refine((value) => {
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, '请使用 IANA 时区，例如 Asia/Singapore');

export const watchIntervalMinutes = z.union([
  z.literal(5),
  z.literal(15),
  z.literal(30),
  z.literal(60),
]);
export type WatchIntervalMinutes = z.infer<typeof watchIntervalMinutes>;

const gmailId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,200}$/, 'Gmail ID 格式无效。');
const githubSegment = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'GitHub 仓库标识无效。')
  .refine((value) => value !== '.' && value !== '..', 'GitHub 仓库标识无效。');
const calendarId = z.string().trim().min(1).max(500).refine((value) => !/[\r\n]/.test(value), '日历 ID 格式无效。');
const calendarEventId = z.string().trim().min(1).max(500).refine((value) => !/[\s/?#]/.test(value), '日历事件 ID 格式无效。');

export const gmailReplyRule = z.object({
  kind: z.literal('gmail.reply'),
  threadId: gmailId,
  sentMessageId: gmailId,
  from: z.email('发件人邮箱格式无效。').trim().max(320).transform((value) => value.toLowerCase()).optional(),
  deadlineAt: z.number().int().positive().max(maxTimestamp).optional(),
}).strict();

export const githubIssueStateRule = z.object({
  kind: z.literal('github.issue_state'),
  owner: githubSegment,
  repository: githubSegment,
  number: z.number().int().positive().max(1_000_000_000),
}).strict();

export const calendarEventTimeRule = z.object({
  kind: z.literal('calendar.event_time'),
  calendarId,
  eventId: calendarEventId,
}).strict();

export const watchRule = z.discriminatedUnion('kind', [
  gmailReplyRule,
  githubIssueStateRule,
  calendarEventTimeRule,
]);
export type WatchRule = z.infer<typeof watchRule>;

export const watchInput = z.object({
  title: z.string().trim().min(1).max(120),
  timezone: watchTimezone,
  intervalMinutes: watchIntervalMinutes.default(15),
  rule: watchRule,
}).strict();
export type WatchInput = z.infer<typeof watchInput>;

export const watchStatus = z.enum([
  'pending',
  'active',
  'paused',
  'blocked',
  'completed',
  'cancelled',
]);
export type WatchStatus = z.infer<typeof watchStatus>;

export const watchServiceId = z.enum(['gmail', 'github', 'calendar']);
export type WatchServiceId = z.infer<typeof watchServiceId>;

export const watchProviderId = z.enum(['google', 'github']);
export type WatchProviderId = z.infer<typeof watchProviderId>;

export const watchEventKind = z.enum([
  'reply',
  'late_reply',
  'timeout',
  'issue_state',
  'rescheduled',
  'cancelled',
  'blocked',
  'degraded',
]);
export type WatchEventKind = z.infer<typeof watchEventKind>;

export const watchGap = z.object({
  from: z.number().int(),
  to: z.number().int(),
}).strict();
export type WatchGap = z.infer<typeof watchGap>;

export const watchEventDelta = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(1000),
  sourceUrl: z.url({ protocol: /^https$/ }).nullable().optional(),
  gap: watchGap.optional(),
  details: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type WatchEventDelta = z.infer<typeof watchEventDelta>;

export const watchEvent = z.object({
  id: uuid,
  watchId: uuid,
  generation: z.number().int().positive(),
  sequence: z.number().int().positive(),
  kind: watchEventKind,
  delta: watchEventDelta,
  observedAt: z.number().int(),
  sourceAt: z.number().int().nullable(),
  read: z.boolean(),
});
export type WatchEvent = z.infer<typeof watchEvent>;

export const watchInboxItem = z.object({
  id: uuid,
  runId: z.null(),
  approvalId: z.null(),
  kind: z.literal('watch'),
  watchId: uuid,
  time: z.number().int(),
  sourceAt: z.number().int().nullable(),
  read: z.boolean(),
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(1000),
  eventKind: watchEventKind,
  sourceUrl: z.url({ protocol: /^https$/ }).nullable(),
});
export type WatchInboxItem = z.infer<typeof watchInboxItem>;

export const watchView = z.object({
  id: uuid,
  input: watchInput,
  status: watchStatus,
  statusReason: z.string().nullable(),
  version: z.number().int().positive(),
  generation: z.number().int().positive(),
  sourceRunId: uuid.nullable(),
  serviceId: watchServiceId,
  providerId: watchProviderId.nullable(),
  accountLabel: z.string().nullable(),
  currentAccountLabel: z.string().nullable(),
  currentServiceRevision: uuid.nullable(),
  permissionMode,
  canEnable: z.boolean(),
  accountMismatch: z.boolean(),
  enableBlockReason: z.string().nullable(),
  initializing: z.boolean(),
  nextCheckAt: z.number().int().nullable(),
  lastAttemptAt: z.number().int().nullable(),
  lastSuccessAt: z.number().int().nullable(),
  pausedAt: z.number().int().nullable(),
  failureCount: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  cooldownUntil: z.number().int().nullable(),
  lastEvent: watchEvent.nullable(),
  sourceUrl: z.url({ protocol: /^https$/ }).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type WatchView = z.infer<typeof watchView>;

export const watchCreateRequest = z.object({
  key: uuid,
  input: watchInput,
}).strict();

export const watchUpdateRequest = z.object({
  expectedVersion: z.number().int().positive(),
  input: watchInput,
}).strict();

export const watchEnableRequest = z.object({
  expectedVersion: z.number().int().positive(),
  serviceRevision: uuid,
}).strict();

export const watchVersionRequest = z.object({
  expectedVersion: z.number().int().positive(),
}).strict();

export const watchEventsPage = z.object({
  items: watchEvent.array(),
  nextCursor: z.string().nullable(),
});
export type WatchEventsPage = z.infer<typeof watchEventsPage>;

export const gmailWatchCandidate = z.object({
  threadId: gmailId,
  sentMessageId: gmailId,
  subject: z.string().max(1000),
  to: z.string().max(1000),
  date: z.string().max(200),
  sentAt: z.number().int().nullable(),
});
export type GmailWatchCandidate = z.infer<typeof gmailWatchCandidate>;

export const gmailWatchCandidatesResponse = z.object({
  items: gmailWatchCandidate.array(),
});

export const calendarWatchCalendar = z.object({
  id: calendarId,
  summary: z.string().max(500),
  timeZone: z.string().max(100).optional(),
  primary: z.boolean().default(false),
});

export const calendarWatchCandidate = z.object({
  calendarId,
  eventId: calendarEventId,
  summary: z.string().max(1000),
  start: z.string().max(100),
  end: z.string().max(100),
  allDay: z.boolean(),
});
export type CalendarWatchCandidate = z.infer<typeof calendarWatchCandidate>;

export const calendarWatchCandidatesResponse = z.object({
  calendars: calendarWatchCalendar.array(),
  selectedCalendarId: z.string().nullable(),
  items: calendarWatchCandidate.array(),
});

export function watchServiceForRule(rule: WatchRule): WatchServiceId {
  switch (rule.kind) {
    case 'gmail.reply': return 'gmail';
    case 'github.issue_state': return 'github';
    case 'calendar.event_time': return 'calendar';
  }
}

export function watchProviderForService(serviceId: WatchServiceId): WatchProviderId {
  return serviceId === 'github' ? 'github' : 'google';
}

export function watchSourceUrl(rule: WatchRule): string | null {
  switch (rule.kind) {
    case 'github.issue_state':
      return `https://github.com/${encodeURIComponent(rule.owner)}/${encodeURIComponent(rule.repository)}/issues/${rule.number}`;
    case 'gmail.reply':
      return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(rule.threadId)}`;
    case 'calendar.event_time':
      return 'https://calendar.google.com/calendar/';
  }
}

export function parseGitHubIssueUrl(raw: string): { owner: string; repository: string; number: number } | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.port) {
    return null;
  }
  const match = /^\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,10})\/?$/.exec(url.pathname);
  if (!match) return null;
  const owner = match[1]!;
  const repository = match[2]!;
  const number = Number(match[3]!);
  if (owner === '.' || owner === '..' || repository === '.' || repository === '..' || !Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  return { owner, repository, number };
}
