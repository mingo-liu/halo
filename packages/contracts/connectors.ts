import { z } from 'zod';
import { calendarId, gmailPermission, googleAuthorizationOutcome, googleOAuthState, googleService, isNonDotSegment } from './google.ts';

export const connectorId = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,47}$/);
export const connectorCategory = z.enum(['productivity', 'communication', 'developer', 'design']);
export const connectorIcon = z.enum(['github', 'gmail', 'calendar', 'drive', 'docs', 'sheets', 'figma', 'slack', 'feishu']);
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
  service: googleService.optional(),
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
  if (url.origin === 'https://slack.com') {
    return url.pathname === '/oauth/v2/authorize';
  }
  if (url.origin === 'https://www.figma.com') {
    return url.pathname === '/oauth';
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
  calendarId,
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

const figmaFileKey = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'Figma 文件 key 无效。');
const figmaNodeId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9:;_-]+$/, 'Figma 节点 ID 无效。');
const figmaCommentId = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'Figma 评论 ID 无效。');

export const figmaGetFileSummaryArgs = z.object({
  fileKey: figmaFileKey,
  depth: z.number().int().min(1).max(4).default(2),
}).strict();

export const figmaGetNodeArgs = z.object({
  fileKey: figmaFileKey,
  nodeId: figmaNodeId,
  depth: z.number().int().min(1).max(6).default(3),
}).strict();

export const figmaListCommentsArgs = z.object({
  fileKey: figmaFileKey,
}).strict();

export const figmaExportNodeImageArgs = z.object({
  fileKey: figmaFileKey,
  nodeId: figmaNodeId,
  format: z.enum(['png', 'svg']).default('png'),
  scale: z.number().min(1).max(2).default(1),
}).strict();

export const figmaPostCommentArgs = z.object({
  fileKey: figmaFileKey,
  message: z.string().trim().min(1).max(4000),
  nodeId: figmaNodeId.optional(),
  commentId: figmaCommentId.optional(),
}).strict();

const googleResourceId = z.string().regex(/^[A-Za-z0-9_-]+$/).min(1).max(200);
const mimeTypeFilter = z.string().trim().regex(/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+_-]+$/).max(200);
const sheetRange = z.string().trim().min(1).max(200).refine(isNonDotSegment);
const sheetCellValue = z.union([z.string().max(50_000), z.number().finite(), z.boolean(), z.null()]);
const sheetValuesMatrix = z.array(z.array(sheetCellValue).max(100)).min(1).max(500);
const sheetValueInputOption = z.enum(['USER_ENTERED', 'RAW']).default('USER_ENTERED');

export const driveListFilesArgs = z.object({
  query: z.string().trim().max(1000).default(''),
  folderId: googleResourceId.optional(),
  mimeType: mimeTypeFilter.optional(),
  pageToken,
  pageSize: z.number().int().min(1).max(50).default(20),
}).strict();

export const driveGetFileArgs = z.object({
  fileId: googleResourceId,
  offset: z.number().int().min(0).max(5_000_000).default(0),
}).strict();

export const driveCreateFolderArgs = z.object({
  name: z.string().trim().min(1).max(255),
  parentId: googleResourceId.optional(),
}).strict();

export const driveCreateTextFileArgs = z.object({
  name: z.string().trim().min(1).max(255),
  content: z.string().max(200_000),
  mimeType: z.enum(['text/plain', 'text/markdown', 'application/json', 'text/csv']).default('text/plain'),
  parentId: googleResourceId.optional(),
}).strict();

export const driveUpdateFileMetadataArgs = z.object({
  fileId: googleResourceId,
  name: z.string().trim().min(1).max(255).optional(),
  description: z.string().max(2000).optional(),
}).strict().refine(
  (value) => value.name !== undefined || value.description !== undefined,
  '请至少提供要更新的名称或描述。',
);

export const docsGetDocumentArgs = z.object({
  documentId: googleResourceId,
  offset: z.number().int().min(0).max(5_000_000).default(0),
}).strict();

export const docsCreateDocumentArgs = z.object({
  title: z.string().trim().min(1).max(255),
  body: z.string().max(200_000).optional(),
}).strict();

export const docsAppendTextArgs = z.object({
  documentId: googleResourceId,
  text: z.string().min(1).max(100_000),
}).strict();

export const docsReplaceTextArgs = z.object({
  documentId: googleResourceId,
  containsText: z.string().min(1).max(1000),
  replaceText: z.string().max(10_000),
  matchCase: z.boolean().default(false),
}).strict();

export const sheetsGetSpreadsheetArgs = z.object({
  spreadsheetId: googleResourceId,
}).strict();

export const sheetsReadRangeArgs = z.object({
  spreadsheetId: googleResourceId,
  range: sheetRange,
}).strict();

export const sheetsCreateSpreadsheetArgs = z.object({
  title: z.string().trim().min(1).max(255),
  sheetTitles: z.string().trim().min(1).max(100).array().min(1).max(20).optional(),
}).strict();

export const sheetsUpdateRangeArgs = z.object({
  spreadsheetId: googleResourceId,
  range: sheetRange,
  values: sheetValuesMatrix,
  valueInputOption: sheetValueInputOption,
}).strict();

export const sheetsAppendRowsArgs = z.object({
  spreadsheetId: googleResourceId,
  range: sheetRange,
  values: sheetValuesMatrix,
  valueInputOption: sheetValueInputOption,
}).strict();

export const CONNECTOR_WRITE_TOOL_NAMES = new Set<string>([
  'drive__create_folder',
  'drive__create_text_file',
  'drive__update_file_metadata',
  'docs__create_document',
  'docs__append_text',
  'docs__replace_text',
  'sheets__create_spreadsheet',
  'sheets__update_range',
  'sheets__append_rows',
  'figma__post_comment',
  'slack__send_message',
  'feishu__send_message',
]);

export function isConnectorWriteTool(tool: string): boolean {
  return CONNECTOR_WRITE_TOOL_NAMES.has(tool);
}
