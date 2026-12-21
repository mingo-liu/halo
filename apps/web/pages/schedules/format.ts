import { getLocale, t } from '../../i18n/index.ts';
import type { Schedule } from '../../../../packages/contracts/index.ts';

export const days = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
export const labels = { active: '已启用', paused: '已暂停', completed: '已完成', cancelled: '已取消', pending: '等待确认' };
export const types = { reminder: '提醒', agent: '智能任务' };
export const formatted = (at: number, zone: string) =>
  new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });
export const date = (at: number, zone: string) => new Date(at).toLocaleDateString('sv-SE', { timeZone: zone });
export function describe(item: Pick<Schedule, 'period' | 'time' | 'timezone'>) {
  const p = item.period;
  if (p.kind === 'once') return formatted(p.at, item.timezone);
  const rule =
    p.kind === 'daily'
      ? t('每日')
      : p.kind === 'monthly'
        ? t('每月') + ' ' + (p.day === 'last' ? t('最后一天') : p.day)
        : (p.kind === 'weekly' ? [p.weekday] : p.days).map((n) => t(days[n - 1]!)).join(', ');
  return rule + ' · ' + item.time;
}
