import { z } from 'zod';
import { ianaTimezone, maxTimestamp } from './common.ts';
import { attachment } from './attachments.ts';
import { accessRequest } from './permissions.ts';
import { watchEventsPage, watchInboxItem } from './watches.ts';
export * from './attachments.ts';
export * from './connectors.ts';
export * from './google.ts';
export * from './permissions.ts';
export * from './watches.ts';

export const id = z.uuid();
export const prompt = z.string().trim().min(1).max(12_000);
export const title = z.string().trim().min(1).max(120);
export const runStatus = z.enum(['queued', 'running', 'retry_wait', 'waiting_approval', 'succeeded', 'failed', 'cancelled']);
export type RunStatus = z.infer<typeof runStatus>;

export function isTerminal(status: RunStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled';
}

export const thread = z.object({
  id, title, createdAt: z.number(), updatedAt: z.number(),
  kind: z.enum(['chat', 'main']).default('chat'),
  pinned: z.boolean().default(false), archived: z.boolean().default(false),
});
export const threadUpdate = z.object({
  title: title.optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, '请选择要修改的会话属性。');
export const run = z.object({
  id, threadId: id, prompt, status: runStatus, createdAt: z.number(), updatedAt: z.number(),
  cancelRequested: z.boolean(), error: z.string().nullable(), retryOf: id.nullable(),
  trigger: z.enum(['manual', 'schedule', 'trial']),
  revision: z.number().int().nonnegative().default(0),
  appliedRevision: z.number().int().nonnegative().default(0),
  attemptId: z.number().int().positive().nullable().default(null),
  retryCount: z.number().int().nonnegative().default(0),
  maxRetries: z.number().int().nonnegative().default(2),
  nextRetryAt: z.number().nullable().default(null),
  deadlineAt: z.number().nullable().default(null),
  lastErrorCode: z.string().nullable().default(null),
});
export const executionAttempt = z.object({
  id: z.number().int().positive(), runId: id, revision: z.number().int().positive(),
  phase: z.enum(['preparing', 'running', 'superseding', 'superseded', 'succeeded', 'failed', 'cancelled']),
  reason: z.enum(['initial', 'correction', 'retry']), createdAt: z.number(),
  finishedAt: z.number().nullable(), errorCode: z.string().nullable(), error: z.string().nullable(),
});
export const operation = z.object({
  id, runId: id, taskId: z.number().int().positive(), callId: z.string(), attemptId: z.number().int().positive(),
  revision: z.number().int().positive(), tool: z.string(), replay: z.enum(['safe', 'unsafe']),
  status: z.enum(['started', 'completed', 'failed', 'uncertain']), result: z.string().nullable(),
  createdAt: z.number(), updatedAt: z.number(),
});
export const source = z.object({ title: z.string(), url: z.url({ protocol: /^https?$/ }), accessedAt: z.number() });
export const artifact = z.object({ id, runId: id, title, markdown: z.string(), sources: z.array(source), createdAt: z.number() });
export const runInboxItem = z.object({
  id, runId: id, approvalId: id.nullable(), time: z.number(), read: z.boolean(),
  kind: z.enum(['approval', 'result', 'failure', 'skipped']),
});
export const reminderItem = z.object({
  id, runId: z.null(), approvalId: z.null(), kind: z.literal('reminder'), scheduleId: id, title, body: prompt,
  dueAt: z.number(), time: z.number(), read: z.boolean(), snoozed: z.boolean(),
});
export const inboxItem = z.discriminatedUnion('kind', [runInboxItem, reminderItem, watchInboxItem]);
export const preferences = z.object({
  language: z.string().trim().max(60), format: z.string().trim().max(400), topics: z.string().trim().max(400),
});
export const scheduleInput = z.object({
  kind: z.enum(['agent','reminder']).optional(), endAt: z.number().int().positive().max(maxTimestamp).nullable().optional(),
  title, prompt, time: z.iso.time({ precision: -1 }),
  period: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('once'), at: z.number().int().positive().max(maxTimestamp) }),
    z.object({ kind: z.literal('monthly'), day: z.union([z.literal('last'), z.number().int().min(1).max(31)]) }),
    z.object({ kind: z.literal('weekdays'), days: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((days) => [...new Set(days)]) }),
    z.object({ kind: z.literal('daily') }),
    z.object({ kind: z.literal('weekly'), weekday: z.number().int().min(1).max(7) }),
  ]),
  timezone: ianaTimezone,
  enabled: z.boolean(),
});
export const schedule = scheduleInput.extend({
  id, kind: z.enum(['agent','reminder']), nextRunAt: z.number().nullable(), version: z.number().int(),
  status: z.enum(['active','paused','completed','cancelled','pending']), lastRunAt: z.number().nullable(),
  sourceRunId: id.nullable(), createdAt: z.number(), updatedAt: z.number(),
});
export const occurrence = z.object({ scheduleId: id, dueAt: z.number(), time: z.number(), runId: id.nullable(),
  status: z.enum(['dispatched','delivered','skipped']) });
export const scheduledHistoryItem = occurrence.extend({ runStatus: runStatus.nullable() });
export const automationHistory = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('schedule'), items: scheduledHistoryItem.array().max(100), nextCursor: z.null() }),
  watchEventsPage.extend({ kind: z.literal('watch') }),
]);
export type AutomationHistoryPage = z.infer<typeof automationHistory>;

export const shellDetails = z.object({
  command: z.string().optional(), cwd: z.string().optional(), exitCode: z.number().int().optional(),
  outputTruncated: z.boolean().optional(), fullOutputPath: z.string().optional(),
});
export const subagent = z.object({
  id, parentRunId: id, parentThreadId: id, childRunId: id, childThreadId: id,
  title, mode: z.enum(['foreground', 'background']), status: runStatus,
  createdAt: z.number(), result: z.string().nullable(), delivered: z.boolean(),
});
export type Subagent = z.infer<typeof subagent>;
export const timelineItem = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('message'), id: z.number(), role: z.enum(['user', 'assistant']), text: z.string(), attachments: attachment.array().optional(),
    input: z.object({ id: z.number().int().positive(), after: z.number().int().nonnegative() }).optional(),
    superseded: z.boolean().optional(), runId: id.optional(), backgroundTask: subagent.pick({ id: true, title: true, childRunId: true }).optional() }),
  z.object({ kind: z.literal('tool'), id: z.number(), callId: z.string(), name: z.string(), state: z.enum(['running', 'waiting', 'done', 'error']), text: z.string(),
    arguments: z.record(z.string(), z.json()).optional(), shell: shellDetails.optional(), outputTruncated: z.boolean().optional() }),
]);
export const history = z.object({ items: z.array(timelineItem), cursor: z.string().nullable() });
export const runSubmission = run.extend({ message: timelineItem });
export const runView = z.object({
  run, items: z.array(timelineItem), partial: z.string(), artifacts: z.array(artifact.omit({ markdown: true })),
  cursor: z.string().nullable(),
  accessRequests: accessRequest.array().default([]),
  adjusting: z.boolean().default(false),
  attempts: executionAttempt.array().default([]),
  operations: operation.array().default([]),
  subagents: subagent.array().default([]),
  delegation: subagent.nullable().default(null),
});

export type Thread = z.infer<typeof thread>;
export type ThreadUpdate = z.infer<typeof threadUpdate>;
export type Run = z.infer<typeof run>;
export type Source = z.infer<typeof source>;
export type Artifact = z.infer<typeof artifact>;
export type InboxItem = z.infer<typeof inboxItem>;
export type Preferences = z.infer<typeof preferences>;
export type ScheduleInput = z.infer<typeof scheduleInput>;
export type Schedule = z.infer<typeof schedule>;
export type TimelineItem = z.infer<typeof timelineItem>;
export type History = z.infer<typeof history>;
export type RunView = z.infer<typeof runView>;
export * from './automations.ts';
