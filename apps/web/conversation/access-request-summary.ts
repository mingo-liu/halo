import { z } from 'zod';
import {
  calendarListCalendarsArgs,
  calendarListEventsArgs,
  docsAppendTextArgs,
  docsCreateDocumentArgs,
  docsGetDocumentArgs,
  docsReplaceTextArgs,
  driveCreateFolderArgs,
  driveCreateTextFileArgs,
  driveGetFileArgs,
  driveListFilesArgs,
  driveUpdateFileMetadataArgs,
  feishuGetDocumentArgs,
  feishuListChatsArgs,
  feishuListMessagesArgs,
  feishuListWikiNodesArgs,
  feishuListWikiSpacesArgs,
  feishuSearchDocumentsArgs,
  feishuSendMessageArgs,
  figmaExportNodeImageArgs,
  figmaGetFileSummaryArgs,
  figmaGetNodeArgs,
  figmaListCommentsArgs,
  figmaPostCommentArgs,
  githubListIssuesArgs,
  githubListRepositoriesArgs,
  gmailGetMessageArgs,
  gmailGetThreadArgs,
  gmailSearchMessagesArgs,
  isConnectorWriteTool,
  sheetsAppendRowsArgs,
  sheetsCreateSpreadsheetArgs,
  sheetsGetSpreadsheetArgs,
  sheetsReadRangeArgs,
  sheetsUpdateRangeArgs,
  slackGetChannelHistoryArgs,
  slackGetThreadRepliesArgs,
  slackListChannelsArgs,
  slackSearchMessagesArgs,
  slackSendMessageArgs,
} from '../../../packages/contracts/connectors.ts';
import type { AccessRequest, TimelineItem } from '../../../packages/contracts/index.ts';
import { pdfAccessScope, sandboxAccessScope } from '../../../packages/contracts/permissions.ts';
import { t } from '../i18n/index.ts';

const webScope = z.object({ query: z.string().optional(), url: z.string().optional() });
const mailMetadata = z.object({ id: z.string(), subject: z.string().default(''), from: z.string().default('') });
const mailResult = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('search'), items: mailMetadata.array() }),
  mailMetadata.extend({ resource: z.literal('message') }),
]);
export type GmailMessageMetadata = z.infer<typeof mailMetadata>;

export { isConnectorWriteTool };

export function gmailMessageId(item: Pick<AccessRequest, 'tool' | 'scope'>): string | undefined {
  if (item.tool !== 'gmail__get_message') return;
  let scope: unknown;
  try { scope = JSON.parse(item.scope); }
  catch { return; }
  const parsed = gmailGetMessageArgs.safeParse(scope);
  return parsed.success ? parsed.data.id : undefined;
}

export function gmailMessageMetadata(messageId: string, items: TimelineItem[]): GmailMessageMetadata | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'tool' || (item.name !== 'gmail__search_messages' && item.name !== 'gmail__get_message') || item.state !== 'done' || item.outputTruncated) continue;
    let output: unknown;
    try { output = JSON.parse(item.text); }
    catch { continue; }
    const parsed = mailResult.safeParse(output);
    if (!parsed.success) continue;
    const candidates = parsed.data.resource === 'search' ? parsed.data.items : [parsed.data];
    const match = candidates.find((value) => value.id === messageId && (value.subject || value.from));
    if (match) return match;
  }
  return undefined;
}

export function accessRequestSummary(item: Pick<AccessRequest, 'tool' | 'scope'>): string {
  const fallback = t('展开详情查看操作范围');
  let scope: unknown;
  try { scope = JSON.parse(item.scope); }
  catch { return fallback; }
  switch (item.tool) {
    case 'write':
    case 'edit':
    case 'bash': {
      const parsed = sandboxAccessScope.safeParse(scope);
      return parsed.success ? [...parsed.data.writePaths, ...parsed.data.domains].join(' · ') || fallback : fallback;
    }
    case 'analyze_pdf': {
      const parsed = pdfAccessScope.safeParse(scope);
      return parsed.success ? `${parsed.data.name} · ${parsed.data.destination}` : fallback;
    }
    case 'gmail__search_messages': {
      const parsed = gmailSearchMessagesArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      return parsed.data.query ? t('搜索邮件：{query}', { query: parsed.data.query }) : t('搜索全部邮件');
    }
    case 'gmail__get_message': {
      const parsed = gmailGetMessageArgs.safeParse(scope);
      return parsed.success ? t('读取一封邮件的正文') : fallback;
    }
    case 'gmail__get_thread': {
      const parsed = gmailGetThreadArgs.safeParse(scope);
      return parsed.success ? t('查看邮件会话中的邮件列表') : fallback;
    }
    case 'github__list_repositories': {
      const parsed = githubListRepositoriesArgs.safeParse(scope);
      return parsed.success ? t('查看仓库列表') : fallback;
    }
    case 'github__list_issues': {
      const parsed = githubListIssuesArgs.safeParse(scope);
      return parsed.success ? `${parsed.data.owner}/${parsed.data.repository} · Issues` : fallback;
    }
    case 'calendar__list_calendars': {
      const parsed = calendarListCalendarsArgs.safeParse(scope);
      return parsed.success ? t('查看日历列表') : fallback;
    }
    case 'calendar__list_events': {
      const parsed = calendarListEventsArgs.safeParse(scope);
      return parsed.success ? t('日历：{id}', { id: parsed.data.calendarId }) : fallback;
    }
    case 'drive__list_files': {
      const parsed = driveListFilesArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      if (parsed.data.query) return t('搜索云端硬盘：{query}', { query: parsed.data.query });
      if (parsed.data.folderId) return t('查看云端硬盘文件夹：{id}', { id: parsed.data.folderId });
      return t('查看云端硬盘文件列表');
    }
    case 'drive__get_file': {
      const parsed = driveGetFileArgs.safeParse(scope);
      return parsed.success ? t('读取云端硬盘文件：{id}', { id: parsed.data.fileId }) : fallback;
    }
    case 'drive__create_folder': {
      const parsed = driveCreateFolderArgs.safeParse(scope);
      return parsed.success ? t('新建云端硬盘文件夹：{name}', { name: parsed.data.name }) : fallback;
    }
    case 'drive__create_text_file': {
      const parsed = driveCreateTextFileArgs.safeParse(scope);
      return parsed.success ? t('新建云端硬盘文件：{name}', { name: parsed.data.name }) : fallback;
    }
    case 'drive__update_file_metadata': {
      const parsed = driveUpdateFileMetadataArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      return parsed.data.name
        ? t('更新云端硬盘文件：{name}', { name: parsed.data.name })
        : t('更新云端硬盘文件信息：{id}', { id: parsed.data.fileId });
    }
    case 'docs__get_document': {
      const parsed = docsGetDocumentArgs.safeParse(scope);
      return parsed.success ? t('读取 Google Docs 文档：{id}', { id: parsed.data.documentId }) : fallback;
    }
    case 'docs__create_document': {
      const parsed = docsCreateDocumentArgs.safeParse(scope);
      return parsed.success ? t('新建 Google Docs 文档：{title}', { title: parsed.data.title }) : fallback;
    }
    case 'docs__append_text': {
      const parsed = docsAppendTextArgs.safeParse(scope);
      return parsed.success ? t('向 Google Docs 文档追加内容：{id}', { id: parsed.data.documentId }) : fallback;
    }
    case 'docs__replace_text': {
      const parsed = docsReplaceTextArgs.safeParse(scope);
      return parsed.success ? t('替换 Google Docs 文档内容：{id}', { id: parsed.data.documentId }) : fallback;
    }
    case 'sheets__get_spreadsheet': {
      const parsed = sheetsGetSpreadsheetArgs.safeParse(scope);
      return parsed.success ? t('读取 Google Sheets 表格信息：{id}', { id: parsed.data.spreadsheetId }) : fallback;
    }
    case 'sheets__read_range': {
      const parsed = sheetsReadRangeArgs.safeParse(scope);
      return parsed.success ? t('读取表格范围：{range}', { range: parsed.data.range }) : fallback;
    }
    case 'sheets__create_spreadsheet': {
      const parsed = sheetsCreateSpreadsheetArgs.safeParse(scope);
      return parsed.success ? t('新建 Google Sheets 表格：{title}', { title: parsed.data.title }) : fallback;
    }
    case 'sheets__update_range': {
      const parsed = sheetsUpdateRangeArgs.safeParse(scope);
      return parsed.success ? t('更新表格范围：{range}', { range: parsed.data.range }) : fallback;
    }
    case 'sheets__append_rows': {
      const parsed = sheetsAppendRowsArgs.safeParse(scope);
      return parsed.success ? t('向表格追加数据：{range}', { range: parsed.data.range }) : fallback;
    }
    case 'figma__get_file_summary': {
      const parsed = figmaGetFileSummaryArgs.safeParse(scope);
      return parsed.success ? t('Figma 文件：{fileKey}', { fileKey: parsed.data.fileKey }) : fallback;
    }
    case 'figma__get_node': {
      const parsed = figmaGetNodeArgs.safeParse(scope);
      return parsed.success ? t('Figma 节点：{fileKey} · {nodeId}', { fileKey: parsed.data.fileKey, nodeId: parsed.data.nodeId }) : fallback;
    }
    case 'figma__list_comments': {
      const parsed = figmaListCommentsArgs.safeParse(scope);
      return parsed.success ? t('Figma 评论列表：{fileKey}', { fileKey: parsed.data.fileKey }) : fallback;
    }
    case 'figma__export_node_image': {
      const parsed = figmaExportNodeImageArgs.safeParse(scope);
      return parsed.success
        ? t('导出 Figma 图片：{fileKey} · {nodeId}（{format}）', {
          fileKey: parsed.data.fileKey,
          nodeId: parsed.data.nodeId,
          format: parsed.data.format.toUpperCase(),
        })
        : fallback;
    }
    case 'figma__post_comment': {
      const parsed = figmaPostCommentArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      const preview = parsed.data.message.length > 80 ? `${parsed.data.message.slice(0, 80)}…` : parsed.data.message;
      if (parsed.data.commentId) {
        return t('回复 Figma 评论（{fileKey}）：{message}', { fileKey: parsed.data.fileKey, message: preview });
      }
      if (parsed.data.nodeId) {
        return t('在 Figma 节点评论（{fileKey} · {nodeId}）：{message}', {
          fileKey: parsed.data.fileKey,
          nodeId: parsed.data.nodeId,
          message: preview,
        });
      }
      return t('发布 Figma 评论（{fileKey}）：{message}', { fileKey: parsed.data.fileKey, message: preview });
    }
    case 'slack__list_channels': {
      const parsed = slackListChannelsArgs.safeParse(scope);
      return parsed.success ? t('查看 Slack 频道列表') : fallback;
    }
    case 'slack__get_channel_history': {
      const parsed = slackGetChannelHistoryArgs.safeParse(scope);
      return parsed.success ? t('频道：{channelId}', { channelId: parsed.data.channelId }) : fallback;
    }
    case 'slack__get_thread_replies': {
      const parsed = slackGetThreadRepliesArgs.safeParse(scope);
      return parsed.success ? t('频道 {channelId} · 线索回复', { channelId: parsed.data.channelId }) : fallback;
    }
    case 'slack__search_messages': {
      const parsed = slackSearchMessagesArgs.safeParse(scope);
      return parsed.success ? t('搜索 Slack 消息：{query}', { query: parsed.data.query }) : fallback;
    }
    case 'slack__send_message': {
      const parsed = slackSendMessageArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      const preview = parsed.data.text.replace(/\s+/g, ' ').trim();
      const clipped = preview.length > 80 ? `${preview.slice(0, 80)}…` : preview;
      return parsed.data.threadTs
        ? t('向频道 {channelId} 线索回复：{text}', { channelId: parsed.data.channelId, text: clipped })
        : t('向频道 {channelId} 发送消息：{text}', { channelId: parsed.data.channelId, text: clipped });
    }
    case 'feishu__search_documents': {
      const parsed = feishuSearchDocumentsArgs.safeParse(scope);
      return parsed.success ? t('搜索飞书文档：{query}', { query: parsed.data.query }) : fallback;
    }
    case 'feishu__get_document': {
      const parsed = feishuGetDocumentArgs.safeParse(scope);
      return parsed.success ? t('读取飞书文档：{id}', { id: parsed.data.documentId }) : fallback;
    }
    case 'feishu__list_wiki_spaces': {
      const parsed = feishuListWikiSpacesArgs.safeParse(scope);
      return parsed.success ? t('查看飞书知识库列表') : fallback;
    }
    case 'feishu__list_wiki_nodes': {
      const parsed = feishuListWikiNodesArgs.safeParse(scope);
      return parsed.success ? t('查看飞书知识库节点：{spaceId}', { spaceId: parsed.data.spaceId }) : fallback;
    }
    case 'feishu__list_chats': {
      const parsed = feishuListChatsArgs.safeParse(scope);
      return parsed.success ? t('查看飞书会话列表') : fallback;
    }
    case 'feishu__list_messages': {
      const parsed = feishuListMessagesArgs.safeParse(scope);
      return parsed.success ? t('读取飞书会话消息：{chatId}', { chatId: parsed.data.chatId }) : fallback;
    }
    case 'feishu__send_message': {
      const parsed = feishuSendMessageArgs.safeParse(scope);
      if (!parsed.success) return fallback;
      const preview = parsed.data.text.slice(0, 60) + (parsed.data.text.length > 60 ? '…' : '');
      return t('发送飞书消息至 {target}：{preview}', { target: parsed.data.receiveId, preview });
    }
    case 'search_web':
    case 'read_source': {
      const parsed = webScope.safeParse(scope);
      if (!parsed.success) return fallback;
      return (item.tool === 'search_web' ? parsed.data.query : parsed.data.url) || fallback;
    }
    default:
      return fallback;
  }
}
