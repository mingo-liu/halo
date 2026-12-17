import { z } from 'zod';
import { gmailPermission, googleAuthorizationOutcome, googleOAuthState } from './google.ts';

export const connectorId = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,47}$/);
export const connectorCategory = z.enum(['productivity', 'communication', 'developer']);
export const connectorIcon = z.enum(['github', 'gmail', 'calendar', 'slack']);
export type ConnectorCategory = z.infer<typeof connectorCategory>;
export type ConnectorIcon = z.infer<typeof connectorIcon>;

export const connectorStatus = z.discriminatedUnion('status', [
  z.object({ status: z.literal('disconnected') }),
  z.object({
    status: z.enum(['connected', 'error']),
    accountLabel: z.string(),
    checkedAt: z.number(),
    message: z.string(),
  }),
]);
export type ConnectorStatus = z.infer<typeof connectorStatus>;

export const connectorCapability = z.object({
  id: z.string(),
  status: connectorStatus,
});
export type ConnectorCapability = z.infer<typeof connectorCapability>;

export const connectorToolSummary = z.object({
  name: z.string(),
  mode: z.enum(['read', 'write']),
  description: z.string(),
});
export type ConnectorToolSummary = z.infer<typeof connectorToolSummary>;

export const connectorView = z.object({
  id: connectorId,
  providerId: connectorId,
  name: z.string(),
  description: z.string(),
  category: connectorCategory,
  featured: z.boolean(),
  icon: connectorIcon,
  configured: z.boolean(),
  unavailableReason: z.string().optional(),
  interactionMode: z.enum(['redirect', 'popup']),
  connection: connectorStatus,
  capabilities: connectorCapability.array().optional(),
  tools: connectorToolSummary.array(),
  supportsTokenAuth: z.boolean(),
  mailApprovalAvailable: z.boolean().optional(),
});
export type ConnectorView = z.infer<typeof connectorView>;

export const connectorList = connectorView.array();

export const connectorAuthorizeRequest = z.object({
  granular: z.boolean().optional(),
  gmailPermissions: gmailPermission.array().min(1).max(2)
    .refine((items) => new Set(items).size === items.length, '权限不能重复。').optional(),
  service: z.enum(['gmail', 'calendar', 'gmailSend']).optional(),
}).strict().optional();
export type ConnectorAuthorizeRequest = z.infer<typeof connectorAuthorizeRequest>;

const allowedAuthorizeUrl = z.url().refine((value) => {
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (url.origin === 'https://github.com') {
    return url.pathname === '/login/oauth/authorize'
      || url.pathname === '/settings/apps/new'
      || /^\/apps\/[a-z0-9-]+\/installations\/new$/.test(url.pathname);
  }
  if (url.origin === 'https://accounts.google.com') {
    return url.pathname === '/o/oauth2/v2/auth';
  }
  if (url.origin === 'https://slack.com') {
    return url.pathname === '/oauth/v2/authorize';
  }
  return false;
});

export const connectorAuthorizeResponse = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redirect'), url: allowedAuthorizeUrl }),
  z.object({ kind: z.literal('form_post'), url: allowedAuthorizeUrl, fields: z.record(z.string(), z.string()) }),
  z.object({ kind: z.literal('popup'), url: allowedAuthorizeUrl, state: googleOAuthState }),
]);
export type ConnectorAuthorizeResponse = z.infer<typeof connectorAuthorizeResponse>;

export const connectorAuthorizeCancel = z.object({ state: googleOAuthState }).strict();
export const connectorOAuthResult = z.object({ state: googleOAuthState, result: googleAuthorizationOutcome });

export const connectorTokenInput = z.object({
  token: z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9_]+$/, '令牌格式无效。'),
}).strict();

const githubSegment = z.string().regex(/^[A-Za-z0-9_.-]+$/).max(100).refine((value) => value !== '.' && value !== '..');
export const githubListRepositoriesArgs = z.object({
  page: z.number().int().min(1).max(100).default(1),
}).strict();
export const githubListIssuesArgs = z.object({
  owner: githubSegment,
  repository: githubSegment,
  page: z.number().int().min(1).max(100).default(1),
}).strict();

const pageToken = z.string().max(2000).default('');
const messageId = z.string().regex(/^[A-Za-z0-9_-]+$/).max(200);
export const gmailSearchMessagesArgs = z.object({
  query: z.string().trim().max(1000).default(''),
  pageToken,
}).strict();
export const gmailGetMessageArgs = z.object({
  id: messageId,
  offset: z.number().int().min(0).max(5_000_000).default(0),
}).strict();
export const gmailGetThreadArgs = z.object({
  id: messageId,
}).strict();

const ianaTimezone = z.string().min(1).max(100).refine((value) => {
  if (/^[+-]/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
  catch { return false; }
}, '请使用 IANA 时区，例如 Asia/Singapore');

export const calendarListCalendarsArgs = z.object({
  pageToken,
}).strict();
export const calendarListEventsArgs = z.object({
  calendarId: z.string().min(1).max(500),
  timeMin: z.iso.datetime({ offset: true }),
  timeMax: z.iso.datetime({ offset: true }),
  timezone: ianaTimezone,
  pageToken,
}).strict().refine((value) => Date.parse(value.timeMax) > Date.parse(value.timeMin), '结束时间必须晚于开始时间。');

const slackChannelId = z.string().regex(/^[A-Za-z0-9_-]+$/).max(64);
const slackTimestamp = z.string().regex(/^\d+(?:\.\d+)?$/).max(40);
const slackCursor = z.string().max(2000).default('');

export const slackListChannelsArgs = z.object({
  types: z.string().trim().min(1).max(200)
    .regex(/^(public_channel|private_channel|mpim|im)(,(public_channel|private_channel|mpim|im))*$/, '频道类型参数无效。')
    .default('public_channel,private_channel'),
  cursor: slackCursor,
  limit: z.number().int().min(1).max(50).default(30),
}).strict();

export const slackGetChannelHistoryArgs = z.object({
  channelId: slackChannelId,
  cursor: slackCursor,
  limit: z.number().int().min(1).max(50).default(30),
  oldest: slackTimestamp.optional(),
  latest: slackTimestamp.optional(),
}).strict();

export const slackGetThreadRepliesArgs = z.object({
  channelId: slackChannelId,
  threadTs: slackTimestamp,
  cursor: slackCursor,
  limit: z.number().int().min(1).max(50).default(30),
}).strict();

export const slackSearchMessagesArgs = z.object({
  query: z.string().trim().min(1).max(1000),
  page: z.number().int().min(1).max(20).default(1),
  count: z.number().int().min(1).max(20).default(10),
}).strict();

export const slackSendMessageArgs = z.object({
  channelId: slackChannelId,
  text: z.string().trim().min(1).max(4000),
  threadTs: slackTimestamp.optional(),
}).strict();
