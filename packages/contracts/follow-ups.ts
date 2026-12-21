import { z } from 'zod';
import { ianaTimezone, maxTimestamp } from './common.ts';
import { period } from './period.ts';
import { calendarEventTimeRule, githubIssueStateRule, gmailReplyRule, watchIntervalMinutes, watchStatus } from './watches.ts';
import { permissionMode } from './permissions.ts';

const instant = z.number().int().positive().max(maxTimestamp);
const intervalMinutes = watchIntervalMinutes.default(15);
const note = z.string().trim().max(1000);
export const followUpInput = z.strictObject({
  goal: z.string().trim().min(1).max(120),
  timezone: ianaTimezone,
  source: z.discriminatedUnion('kind', [
    gmailReplyRule.extend({ intervalMinutes, deadlineAt: instant }),
    githubIssueStateRule.extend({ intervalMinutes, deadlineAt: instant.optional() }),
    calendarEventTimeRule.extend({ intervalMinutes }),
    z.strictObject({ kind: z.literal('check_in'), period, time: z.iso.time({ precision: -1 }), question: note.optional() }),
  ]),
});
export type FollowUpInput = z.infer<typeof followUpInput>;
export const followUp = followUpInput.extend({
  id: z.uuid(), version: z.int().positive(), round: z.int().nonnegative(),
  status: watchStatus, phase: z.enum(['waiting', 'needs_review']).nullable(),
  sourceRunId: z.uuid().nullable(), createdAt: z.int(), updatedAt: z.int(),
  canContinue: z.boolean(),
});
export type FollowUp = z.infer<typeof followUp>;
export const followUpView = followUp.extend({
  nextAt: z.number().nullable(), lastSuccessAt: z.number().nullable(),
  account: z.object({
    label: z.string().nullable(), revision: z.uuid().nullable(), permission: permissionMode,
    available: z.boolean(), mismatch: z.boolean(),
  }).nullable(),
});
export type FollowUpView = z.infer<typeof followUpView>;
export const followUpEvent = z.object({
  id: z.uuid(), followUpId: z.uuid(), sequence: z.int(), round: z.int(), time: z.int(),
  kind: z.enum(['create','enable','pause','cancel','complete','continue','review','blocked','degraded']),
  summary: z.string(), note: z.string().nullable(), dueAt: z.int().nullable(),
});
export type FollowUpEvent = z.infer<typeof followUpEvent>;
export const followUpInbox = z.object({
  kind: z.literal('follow_up'), id: z.uuid(), runId: z.null(), approvalId: z.null(),
  followUpId: z.uuid(), round: z.int(), time: z.int(), dueAt: z.int().nullable(),
  read: z.boolean(), title: z.string(), body: z.string(), current: followUpView.nullable(),
});
export type FollowUpInbox = z.infer<typeof followUpInbox>;
export const followUpCreate = followUpInput.extend({ key: z.uuid() });
export const followUpCommand = z.strictObject({ key: z.uuid(), expectedVersion: z.int().positive() });
export const followUpEnable = followUpCommand.extend({ serviceRevision: z.uuid().optional() });
export const followUpResolve = z.discriminatedUnion('decision', [
  followUpCommand.extend({ decision: z.literal('complete'), note: note.optional() }),
  followUpEnable.extend({ decision: z.literal('continue'), note: note.optional(), deadlineAt: instant.optional() }),
]);
