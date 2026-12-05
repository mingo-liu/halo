import { z } from 'zod';
import { attachment } from './attachments.ts';
import { accessRequest } from './permissions.ts';
export * from './attachments.ts';
export * from './github.ts';
export * from './google.ts';
export * from './permissions.ts';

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
export const note = z.object({ id, title, markdown: z.string(), version: z.number(), updatedAt: z.number() });
export const approval = z.object({
  id, runId: id, noteId: id, noteTitle: title, version: z.number(),
  before: z.string(), after: z.string(), expiresAt: z.number(),
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'applied', 'conflict', 'cancelled']),
});
export const inboxItem = z.object({
  id, runId: id, approvalId: id.nullable(), time: z.number(), read: z.boolean(),
  kind: z.enum(['approval', 'result', 'failure', 'skipped']),
});
export const preferences = z.object({
  language: z.string().trim().max(60), format: z.string().trim().max(400), topics: z.string().trim().max(400),
});
export const scheduleInput = z.object({
  title, prompt, time: z.iso.time({ precision: -1 }),
  period: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('daily') }),
    z.object({ kind: z.literal('weekly'), weekday: z.number().int().min(1).max(7) }),
  ]),
  timezone: z.string().trim().min(1).max(100).refine((value) => {
    if (/^[+-]/.test(value)) return false;
    try { new Intl.DateTimeFormat('zh-CN', { timeZone: value }); return true; }
    catch { return false; }
  }, '请使用 IANA 时区，例如 Asia/Singapore'),
  enabled: z.boolean(),
});
export const schedule = scheduleInput.extend({ id, nextRunAt: z.number().nullable() });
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
  approvals: z.array(approval), cursor: z.string().nullable(),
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
export type Note = z.infer<typeof note>;
export type Approval = z.infer<typeof approval>;
export type InboxItem = z.infer<typeof inboxItem>;
export type Preferences = z.infer<typeof preferences>;
export type ScheduleInput = z.infer<typeof scheduleInput>;
export type Schedule = z.infer<typeof schedule>;
export type TimelineItem = z.infer<typeof timelineItem>;
export type History = z.infer<typeof history>;
export type RunView = z.infer<typeof runView>;
