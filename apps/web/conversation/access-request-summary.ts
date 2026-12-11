import { z } from 'zod';
import type { AccessRequest, TimelineItem } from '../../../packages/contracts/index.ts';
import { pdfAccessScope, sandboxAccessScope } from '../../../packages/contracts/permissions.ts';
import { gmailRead, googleCalendarRead } from '../../../packages/contracts/google.ts';
import { githubRead } from '../../../packages/contracts/github.ts';
import { t } from '../i18n/index.ts';

const webScope = z.object({ query: z.string().optional(), url: z.string().optional() });
const mailMetadata = z.object({ id: z.string(), subject: z.string().default(''), from: z.string().default('') });
const mailResult = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('search'), items: mailMetadata.array() }),
  mailMetadata.extend({ resource: z.literal('message') }),
]);
export type GmailMessageMetadata = z.infer<typeof mailMetadata>;

export function gmailMessageId(item: Pick<AccessRequest, 'tool' | 'scope'>): string | undefined {
  if (item.tool !== 'gmail_read') return;
  let scope: unknown;
  try { scope = JSON.parse(item.scope); }
  catch { return; }
  const parsed = gmailRead.safeParse(scope);
  return parsed.success && parsed.data.resource === 'message' ? parsed.data.id : undefined;
}

export function gmailMessageMetadata(messageId: string, items: TimelineItem[]): GmailMessageMetadata | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'tool' || item.name !== 'gmail_read' || item.state !== 'done' || item.outputTruncated) continue;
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
    case 'gmail_read': {
      const parsed = gmailRead.safeParse(scope);
      if (!parsed.success) return fallback;
      const value = parsed.data;
      if (value.resource === 'search') return value.query ? t('搜索邮件：{query}', { query: value.query }) : t('搜索全部邮件');
      return value.resource === 'thread' ? t('查看邮件会话中的邮件列表') : t('读取一封邮件的正文');
    }
    case 'github_read': {
      const parsed = githubRead.safeParse(scope);
      if (!parsed.success) return fallback;
      const value = parsed.data;
      return value.resource === 'repositories' ? t('查看仓库列表') : `${value.owner}/${value.repository} · Issues`;
    }
    case 'google_calendar_read': {
      const parsed = googleCalendarRead.safeParse(scope);
      if (!parsed.success) return fallback;
      return parsed.data.resource === 'calendars' ? t('查看日历列表') : t('日历：{id}', { id: parsed.data.calendarId });
    }
    case 'search_web':
    case 'read_source': {
      const parsed = webScope.safeParse(scope);
      if (!parsed.success) return fallback;
      return (item.tool === 'search_web' ? parsed.data.query : parsed.data.url) || fallback;
    }
  }
}
