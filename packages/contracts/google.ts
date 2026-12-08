import { z } from 'zod';

export const googleService = z.enum(['gmail', 'calendar', 'gmailSend']);
export type GoogleService = z.infer<typeof googleService>;
export const gmailPermission = z.enum(['gmail', 'gmailSend']);
export type GmailPermission = z.infer<typeof gmailPermission>;
export const googleAuthorizationRequest = z.union([
  z.object({ service: googleService }).strict(),
  z.object({ service: z.literal('gmail'), granular: z.literal(true) }).strict(),
  z.object({ gmailPermissions: gmailPermission.array().min(1).max(2).refine((items) => new Set(items).size === items.length) }).strict(),
]);
export type GoogleAuthorizationRequest = z.infer<typeof googleAuthorizationRequest>;
export const googleConnection = z.discriminatedUnion('status', [
  z.object({ status: z.literal('disconnected') }),
  z.object({ status: z.enum(['connected', 'error']), email: z.email(), checkedAt: z.number(), message: z.string() }),
]);
export const googleConnections = z.object({
  configured: z.boolean(), authorized: z.boolean(), gmail: googleConnection, calendar: googleConnection,
  gmailSend: googleConnection.optional(),
  mailApprovalAvailable: z.boolean().optional(),
});
export type GoogleConnections = z.infer<typeof googleConnections>;
export const googleOAuthState = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const googleAuthorizationOutcome = z.enum(['connected', 'denied', 'expired', 'changed', 'failed']);
export const googleAuthorizationResult = z.object({ state: googleOAuthState, result: googleAuthorizationOutcome });
export const googleAuthorization = z.object({ state: googleOAuthState, url: z.url().refine((value) => {
  const url = new URL(value);
  return url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth' && !url.username && !url.password;
}) });

const pageToken = z.string().max(2000).default('');
const messageId = z.string().regex(/^[A-Za-z0-9_-]+$/).max(200);
export const gmailRead = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('search'), query: z.string().trim().max(1000), pageToken }),
  z.object({ resource: z.literal('message'), id: messageId, offset: z.number().int().min(0).max(5_000_000).default(0) }),
  z.object({ resource: z.literal('thread'), id: messageId }),
]);
const timezone = z.string().min(1).max(100).refine((value) => {
  if (/^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}, '请使用 IANA 时区，例如 Asia/Singapore');
export const googleCalendarRead = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('calendars'), pageToken }),
  z.object({ resource: z.literal('events'), calendarId: z.string().min(1).max(500),
    timeMin: z.iso.datetime({ offset: true }), timeMax: z.iso.datetime({ offset: true }), timezone, pageToken,
  }).refine((value) => Date.parse(value.timeMax) > Date.parse(value.timeMin), '结束时间必须晚于开始时间。'),
]);
