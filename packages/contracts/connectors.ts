import { z } from 'zod';
import { gmailPermission, googleAuthorizationOutcome, googleOAuthState } from './google.ts';

export const connectorId = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,47}$/);
export const connectorCategory = z.enum(['productivity', 'communication', 'developer']);
export const connectorIcon = z.enum(['github', 'gmail', 'calendar', 'feishu']);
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
  if (url.origin === 'https://accounts.feishu.cn') {
    return url.pathname === '/open-apis/authen/v1/authorize';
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

const feishuId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, '飞书资源 ID 格式无效。');
const feishuOptionalId = z.string().trim().max(200).refine((value) => value === '' || /^[A-Za-z0-9_-]+$/.test(value), '飞书资源 ID 格式无效。').default('');
const feishuOptionalTimestamp = z.string().trim().max(32).refine((value) => value === '' || /^\d{1,16}$/.test(value), '时间戳格式无效。').default('');

export const feishuSearchDocumentsArgs = z.object({
  query: z.string().trim().min(1).max(500),
  count: z.number().int().min(1).max(20).default(10),
  offset: z.number().int().min(0).max(10_000).default(0),
}).strict();

export const feishuGetDocumentArgs = z.object({
  documentId: feishuId,
  offset: z.number().int().min(0).max(5_000_000).default(0),
}).strict();

export const feishuListWikiSpacesArgs = z.object({
  pageToken,
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict();

export const feishuListWikiNodesArgs = z.object({
  spaceId: feishuId,
  parentNodeToken: feishuOptionalId,
  pageToken,
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict();

export const feishuListChatsArgs = z.object({
  pageToken,
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict();

export const feishuListMessagesArgs = z.object({
  chatId: feishuId,
  startTime: feishuOptionalTimestamp,
  endTime: feishuOptionalTimestamp,
  pageToken,
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict();

export const feishuSendMessageArgs = z.object({
  receiveId: feishuId,
  receiveIdType: z.enum(['chat_id', 'open_id']),
  text: z.string().trim().min(1).max(4000),
}).strict();
