import { z } from 'zod';
import {
  calendarListCalendarsArgs,
  calendarListEventsArgs,
  feishuGetDocumentArgs,
  feishuListChatsArgs,
  feishuListMessagesArgs,
  feishuListWikiNodesArgs,
  feishuListWikiSpacesArgs,
  feishuSearchDocumentsArgs,
  feishuSendMessageArgs,
  githubListIssuesArgs,
  githubListRepositoriesArgs,
  gmailGetMessageArgs,
  gmailGetThreadArgs,
  gmailSearchMessagesArgs,
} from '../../../packages/contracts/connectors.ts';
import type { AccessRequest, TimelineItem } from '../../../packages/contracts/index.ts';
import { pdfAccessScope, sandboxAccessScope } from '../../../packages/contracts/permissions.ts';
import { t } from '../i18n/index.ts';

const webScope = z.object({ query: z.string().optional(), url: z.string().optional() });
export const writeConnectorTools = new Set(['feishu__send_message']);
const mailMetadata = z.object({ id: z.string(), subject: z.string().default(''), from: z.string().default('') });
const mailResult = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('search'), items: mailMetadata.array() }),
  mailMetadata.extend({ resource: z.literal('message') }),
]);
export type GmailMessageMetadata = z.infer<typeof mailMetadata>;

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
