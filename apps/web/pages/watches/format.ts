import { getLocale, t } from '../../i18n/index.ts';
import type { WatchEvent, WatchRule, WatchStatus } from '../../../../packages/contracts/index.ts';

export const statusLabels: Record<WatchStatus, string> = {
  pending: '等待确认',
  active: '运行中',
  paused: '已暂停',
  blocked: '已阻塞',
  completed: '已完成',
  cancelled: '已取消',
};

export const kindLabels: Record<WatchRule['kind'], string> = {
  'github.issue_state': 'GitHub Issue 状态',
  'gmail.reply': 'Gmail 邮件回复',
  'calendar.event_time': 'Google Calendar 日程变化',
};

export const reasonLabels: Record<string, string> = {
  already_cancelled: '关注对象已取消，已自动完成。',
  already_ended: '关注对象已结束，已自动完成。',
  reply_received: '已收到符合条件的回复，关注已完成。',
  late_reply_received: '截止后收到回复，关注已完成。',
  deadline_timeout: '到达截止时间未发现符合条件的回复，关注已完成。',
  event_cancelled: '日程已取消，关注已完成。',
  event_ended: '日程已超过结束时间，关注已完成。',
  backup_restored: '从备份恢复后已自动暂停，请核对后重新启用。',
  permission_changed: '对应服务权限已不再是“允许”，已暂停自动检查。',
  connector_disconnected: '对应服务连接已断开，请重新连接并确认恢复。',
  connector_reauthorized: '对应服务已重新授权，请确认后恢复检查。',
  account_changed: '连接账号已更换，不能沿用旧目标和基线，请编辑目标后重新确认。',
  auth_invalid: '服务授权已失效，请在设置中重新连接后再恢复。',
  target_not_found: '找不到目标对象或无权访问，已停止检查。',
  target_moved: '目标地址已转移，请核对新目标后重新启用。',
  pull_request_unsupported: '该编号为 Pull Request，首版仅支持 Issue。',
  recurring_master_unsupported: '不支持关注整个重复日程系列，请选择具体某一场实例。',
  thread_too_large: '邮件线程消息过多或过大，首版暂不支持持续关注。',
  anchor_invalid: '找不到原发件锚点或邮件时间缺失，已停止检查。',
  ambiguous_timestamp: '存在同毫秒边界邮件，无法可靠判定回复顺序。',
  incomplete_data: '线程部分元数据不完整，无法可靠判定超时。',
  identity_changed: '目标资源身份发生变化，已停止检查。',
  user_paused: '已手动暂停检查。',
  user_cancelled: '已手动取消关注。',
};

export const eventKindLabels: Record<WatchEvent['kind'], string> = {
  reply: '收到回复',
  late_reply: '截止后回复',
  timeout: '截止未回复',
  issue_state: 'Issue 状态变更',
  rescheduled: '日程改期',
  cancelled: '日程取消',
  blocked: '检查已阻塞',
  degraded: '检查暂时异常',
};

export const formatted = (at: number, zone: string) =>
  new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });

export function describeRule(rule: WatchRule): string {
  switch (rule.kind) {
    case 'github.issue_state':
      return `${rule.owner}/${rule.repository} #${rule.number}`;
    case 'gmail.reply':
      return rule.from
        ? t('Gmail 线程 {threadId} · 发件人 {from}', { threadId: rule.threadId, from: rule.from })
        : t('Gmail 线程 {threadId}', { threadId: rule.threadId });
    case 'calendar.event_time':
      return t('日历 {calendarId} · 事件 {eventId}', { calendarId: rule.calendarId, eventId: rule.eventId });
  }
}

export function readFieldsDescription(kind: WatchRule['kind']): string {
  switch (kind) {
    case 'github.issue_state':
      return '仅读取单个 Issue 的资源 ID、编号和 open/closed 状态，不读取正文和评论。';
    case 'gmail.reply':
      return '仅读取线程内邮件的 ID、时间戳、标签与 From 头，不下载正文、附件和摘要。';
    case 'calendar.event_time':
      return '仅读取单个事件实例的状态、标题与起止时间，不读取其他日程。';
  }
}

export function stopConditionDescription(rule: WatchRule, timezone: string): string {
  switch (rule.kind) {
    case 'github.issue_state':
      return t('持续关注，直到你手动暂停或取消。');
    case 'gmail.reply':
      return rule.deadlineAt !== undefined
        ? t('收到符合条件的来信，或到达截止时间（{time}）后自动完成。', { time: formatted(rule.deadlineAt, timezone) })
        : t('无截止时间，将持续检查直到收到符合条件的来信或你手动停止。');
    case 'calendar.event_time':
      return t('确认日程取消或超过最新结束时间后自动完成。');
  }
}
