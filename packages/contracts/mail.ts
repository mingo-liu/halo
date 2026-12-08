import { z } from 'zod';

export const mailAddress = z.email().max(254).refine((value) => /^[!-~]+$/.test(value) && !/[\r\n]/.test(value), '请输入完整的邮箱地址。');
export const mailContent = z.object({
  to: mailAddress.array().min(1).max(20),
  subject: z.string().max(200).refine((text) => !/[\x00-\x1f\x7f]/.test(text), '邮件主题不能包含控制字符或换行。').transform((text) => text.trim()).pipe(z.string().min(1)),
  body: z.string().min(1).max(16_000).refine((text) => text.trim().length > 0 && !text.includes('\0'), '请输入邮件正文。'),
}).strict();
export const mailVersion = z.number().int().positive();
export const mailDraft = mailContent.strip().extend({
  id: z.uuid(), runId: z.uuid(), threadId: z.uuid(), from: mailAddress, version: mailVersion,
  state: z.enum(['pending', 'queued', 'sending', 'submitted', 'rejected', 'expired', 'stale', 'failed', 'unknown']),
  updatedAt: z.number(), expiresAt: z.number(), approvedAt: z.number().nullable(),
  messageId: z.string().nullable(), gmailThreadId: z.string().nullable(), error: z.string().nullable(),
});
export const mailDecision = z.object({
  version: mailVersion, decision: z.enum(['approve', 'reject']),
}).strict();
export const mailEdit = z.object({ version: mailVersion, content: mailContent }).strict();
export const mailDraftList = z.object({ reviewEnabled: z.boolean(), drafts: mailDraft.array() });
export type MailContent = z.infer<typeof mailContent>;
export type MailDraft = z.infer<typeof mailDraft>;
