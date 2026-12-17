import { z } from 'zod';
import {
  calendarListCalendarsArgs,
  calendarListEventsArgs,
  githubListIssuesArgs,
  githubListRepositoriesArgs,
  gmailGetMessageArgs,
  gmailGetThreadArgs,
  gmailSearchMessagesArgs,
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

const connectorWriteTools = new Set(['slack__send_message']);

export function isConnectorWriteTool(tool: string): boolean {
  return connectorWriteTools.has(tool);
}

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
