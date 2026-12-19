import { defineTool } from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { scheduleInput } from '../../../packages/contracts/index.ts';
import type { ScheduleInput } from '../../../packages/contracts/index.ts';
import type { Store, StoredRun } from '../storage/store.ts';
import { absoluteTime, localAt, preview, relativeAmount } from '../schedules.ts';
import { HttpError, required } from '../errors.ts';
import { isPrivateConversationRun } from './workspace-memory.ts';

export const planTools = ['create_schedule', 'list_schedules', 'update_schedule', 'cancel_schedule', 'snooze_reminder'];
const format =
  'timing syntax: +30m or +2h from message, +1d 15:00 for tomorrow, YYYY-MM-DD HH:mm, daily HH:mm, weekly 1,3,5 HH:mm (ISO Mon=1), monthly 31 HH:mm or monthly last HH:mm. Optional through inclusive YYYY-MM-DD.';
export function timing(value: string, zone: string, base: number): Pick<ScheduleInput, 'period' | 'time'> {
  const offset = /^\+(\d+)(m|h)$/.exec(value);
  if (offset) {
    const at = base + relativeAmount(offset[1]!, offset[2]!) * (offset[2] === 'h' ? 3600000 : 60000);
    return { period: { kind: 'once', at }, time: localAt(at, zone).toPlainTime().toString({ smallestUnit: 'minute' }) };
  }
  const match = /^(.+) (\d\d:\d\d)$/.exec(value);
  if (!match) throw new HttpError(400, format);
  const rule = match[1]!,
    time = match[2]!;
  if (rule === 'daily') return { time, period: { kind: 'daily' } };
  if (/^weekly [1-7](,[1-7])*$/.test(rule))
    return { time, period: { kind: 'weekdays', days: [...new Set(rule.slice(7).split(',').map(Number))] } };
  if (/^monthly (last|\d{1,2})$/.test(rule))
    return { time, period: { kind: 'monthly', day: rule.endsWith('last') ? 'last' : Number(rule.slice(8)) } };
  const date = /^\+\d+d$/.test(rule)
    ? localAt(base, zone)
        .toPlainDate()
        .add({ days: relativeAmount(rule.slice(1, -1), 'd') })
        .toString()
    : z.iso.date().parse(rule);
  return { time, period: { kind: 'once', at: absoluteTime(date, time, zone) } };
}
function result(value: string) {
  return { output: [{ type: 'text' as const, text: value }] };
}
const target = { id: str(), expectedVersion: int() };
export function scheduleTools(store: Store, current: (id: number) => StoredRun) {
  function context(id: number) {
    const run = current(id);
    if (!isPrivateConversationRun(store, run)) throw new HttpError(403, '只有用户对话可以管理计划。');
    return { run, base: () => store.scheduleContext(run), zone: store.runTimezone(run) };
  }
  return [
    defineTool({
      name: 'create_schedule',
      replay: 'safe',
      executionMode: 'sequential',
      description:
        'Schedule a reminder (literal notification) or agent (work). Recurring agent work needs user activation. ' +
        format,
      parameters: obj({
        kind: str(),
        title: str(),
        prompt: str(),
        timing: str(),
        through: opt(str()),
      }),
      async execute(a, api) {
        const { run, base, zone } = context(api.conversationId);
        return result(
          store.scheduleTool(run, api.taskId, () => {
            const timezone = zone;
            const data = scheduleInput.parse({
              ...a,
              ...timing(a.timing, timezone, base()),
              timezone,
              enabled: true,
              endAt: a.through ? absoluteTime(z.iso.date().parse(a.through), '23:59:59.999', timezone) : null,
            });
            return store.plans.create(data, {
              sourceRunId: run.id,
              pending: data.kind === 'agent' && data.period.kind !== 'once',
            });
          }),
        );
      },
    }),
    defineTool({
      name: 'list_schedules',
      replay: 'safe',
      description:
        'Find schedules by query, kind or status. Optional from/to inclusive YYYY-MM-DD up to 31 days. Includes recent reminder inbox ids for snooze.',
      parameters: obj({ query: opt(str()), kind: opt(str()), status: opt(str()), from: opt(str()), to: opt(str()) }),
      async execute(a, api) {
        const { zone } = context(api.conversationId);
        const start = a.from ? absoluteTime(z.iso.date().parse(a.from), '00:00', zone) : Date.now();
        const end = a.to || a.from ? absoluteTime(z.iso.date().parse(a.to ?? a.from), '23:59:59.999', zone) : undefined;
        if (end && (end < start || end - start > 32 * 86400000))
          throw new HttpError(400, '请选择一个月以内的日期范围。');
        const plans = store
          .listSchedules()
          .filter(
            (p) =>
              (!a.kind || p.kind === a.kind) &&
              (a.status ? p.status === a.status : !['completed', 'cancelled'].includes(p.status)) &&
              (!a.query || (p.title + ' ' + p.prompt).toLowerCase().includes(a.query.toLowerCase())),
          )
          .flatMap((p) => {
            const times = p.nextRunAt ? preview(p, Math.max(start, p.nextRunAt), end, end ? 32 : 1) : [];
            return end && !times.length
              ? []
              : [{ ...p, prompt: p.prompt.slice(0, 200), times: times.map((t) => localAt(t, zone).toPlainDateTime().toString()) }];
          });
        const reminders = store
          .listInbox()
          .filter((i) => i.kind === 'reminder' && !i.snoozed)
          .slice(0, 5)
          .map((i) => ({ id: i.id, title: 'title' in i ? i.title : '', time: i.time }));
        return result(JSON.stringify({ total: plans.length, plans: plans.slice(0, 30), reminders }));
      },
    }),
    defineTool({
      name: 'update_schedule',
      replay: 'safe',
      executionMode: 'sequential',
      description:
        'Edit one schedule. action is edit, pause or resume. Use postponeMinutes for shifting a one-time reminder relative to its old time. ' +
        format,
      parameters: obj({
        ...target,
        action: str(),
        title: opt(str()),
        prompt: opt(str()),
        timing: opt(str()),
        through: opt(str()),
        postponeMinutes: opt(int()),
      }),
      async execute(a, api) {
        const { run, base } = context(api.conversationId);
        return result(
          store.scheduleTool(run, api.taskId, () => {
            const old = required(store.getSchedule(a.id));
            const timezone = old.timezone;
            const action = z.enum(['edit', 'pause', 'resume']).parse(a.action);
            const change: Partial<ScheduleInput> = {
              timezone,
              title: a.title ?? old.title,
              prompt: a.prompt ?? old.prompt,
              enabled: action === 'edit' ? old.enabled : action === 'resume',
            };
            if (a.through) change.endAt = absoluteTime(z.iso.date().parse(a.through), '23:59:59.999', timezone);
            if (a.timing) Object.assign(change, timing(a.timing, timezone, base()));
            if (a.postponeMinutes !== undefined) {
              if (old.period.kind !== 'once' || a.timing) throw new HttpError(400, '只能推迟单次计划。');
              Object.assign(change, timing('+' + a.postponeMinutes + 'm', timezone, old.period.at));
            }
            return store.plans.change(
              a.id,
              a.expectedVersion,
              change,
              old.kind === 'agent' && action !== 'pause' ? 'propose' : 'edit',
            );
          }),
        );
      },
    }),
    defineTool({
      name: 'cancel_schedule',
      replay: 'safe',
      executionMode: 'sequential',
      description: 'Cancel one explicitly identified schedule.',
      parameters: obj(target),
      async execute(a, api) {
        const { run } = context(api.conversationId);
        return result(
          store.scheduleTool(run, api.taskId, () => store.plans.change(a.id, a.expectedVersion, {}, 'cancel')),
        );
      },
    }),
    defineTool({
      name: 'snooze_reminder',
      replay: 'safe',
      executionMode: 'sequential',
      description: 'Snooze one delivered notification by inbox id.',
      parameters: obj({ inboxId: str(), minutes: int() }),
      async execute(a, api) {
        const { run, base } = context(api.conversationId);
        return result(store.scheduleTool(run, api.taskId, () => store.plans.snooze(a.inboxId, a.minutes, base())));
      },
    }),
  ];
}
