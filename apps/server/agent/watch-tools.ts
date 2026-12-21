import { randomUUID } from 'node:crypto';
import { followUpInput } from '../../../packages/contracts/follow-ups.ts';
import { timing } from './schedule-tools.ts';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { watchInput } from '../../../packages/contracts/watches.ts';
import type { WatchRule } from '../../../packages/contracts/watches.ts';
import { HttpError } from '../errors.ts';
import { absoluteTime, localAt, relativeAmount } from '../schedules.ts';
import type { Store, StoredRun } from '../storage/store.ts';
import { formatWatchInstant } from '../storage/watches.ts';
import { isPrivateConversationRun } from './workspace-memory.ts';

export const watchToolNames = ['propose_watch', 'propose_follow_up'] as const;

function parseWatchDeadline(value: string, timezone: string, base: () => number): number {
  const trimmed = value.trim();
  const offset = /^\+(\d+)(m|h|d)$/.exec(trimmed);
  if (offset) {
    const amount = relativeAmount(offset[1]!, offset[2]!);
    const unit = offset[2]!;
    if (unit === 'm') return base() + amount * 60_000;
    if (unit === 'h') return base() + amount * 3_600_000;
    const baseLocal = localAt(base(), timezone);
    return baseLocal.add({ days: amount }).epochMilliseconds;
  }
  const relativeDate = /^\+(\d+)d (\d\d:\d\d)$/.exec(trimmed);
  if (relativeDate) {
    const date = localAt(base(), timezone).toPlainDate().add({ days: relativeAmount(relativeDate[1]!, 'd') }).toString();
    return absoluteTime(date, relativeDate[2]!, timezone);
  }
  const localDateTime = /^(\d{4}-\d{2}-\d{2}) (\d\d:\d\d)$/.exec(trimmed);
  if (localDateTime) {
    return absoluteTime(localDateTime[1]!, localDateTime[2]!, timezone);
  }
  const parsedIso = z.iso.datetime({ offset: true }).safeParse(trimmed);
  if (parsedIso.success) {
    return Date.parse(parsedIso.data);
  }
  throw new HttpError(400, '截止时间格式无效，请使用 +3d、+24h、YYYY-MM-DD HH:mm 或带时区偏移的 ISO 时间。');
}

export function watchTools(store: Store, current: (id: number) => StoredRun) {
  return [
    defineTool({
      name: 'propose_watch',
      replay: 'safe',
      executionMode: 'sequential',
      description:
        'Create a pending proactive watch draft (not enabled until the user manually confirms and activates it in Automations -> Watches). '
        + 'Makes no network calls. Supports kind: "gmail.reply" (requires threadId, sentMessageId; optional from, deadline as +3d / +24h / YYYY-MM-DD HH:mm / RFC3339), '
        + '"github.issue_state" (requires owner, repository, number), or "calendar.event_time" (requires calendarId, eventId of a single event or expanded recurring instance). '
        + 'Always clarify missing IDs or ambiguous targets before calling. Report clearly that the draft is not yet enabled.',
      parameters: obj({
        kind: str(),
        title: str(),
        intervalMinutes: opt(int()),
        threadId: opt(str()),
        sentMessageId: opt(str()),
        from: opt(str()),
        deadline: opt(str()),
        owner: opt(str()),
        repository: opt(str()),
        number: opt(int()),
        calendarId: opt(str()),
        eventId: opt(str()),
      }),
      async execute(args, api) {
        const run = current(api.conversationId);
        if (!isPrivateConversationRun(store, run)) {
          throw new HttpError(403, '只有用户发起的主对话可以创建关注草案。');
        }
        const timezone = store.runTimezone(run);
        const output = store.watchTool(run, api.taskId, () => {
          let rule: WatchRule;
          if (args.kind === 'gmail.reply') {
            if (!args.threadId || !args.sentMessageId) {
              throw new HttpError(400, '创建 Gmail 回复关注需要明确的 threadId 和 sentMessageId。');
            }
            rule = {
              kind: 'gmail.reply',
              threadId: args.threadId,
              sentMessageId: args.sentMessageId,
              ...(args.from ? { from: args.from } : {}),
              ...(args.deadline ? { deadlineAt: parseWatchDeadline(args.deadline, timezone, () => store.scheduleContext(run)) } : {}),
            };
          } else if (args.kind === 'github.issue_state') {
            if (!args.owner || !args.repository || args.number === undefined) {
              throw new HttpError(400, '创建 GitHub Issue 关注需要 owner、repository 和 number。');
            }
            rule = {
              kind: 'github.issue_state',
              owner: args.owner,
              repository: args.repository,
              number: args.number,
            };
          } else if (args.kind === 'calendar.event_time') {
            if (!args.calendarId || !args.eventId) {
              throw new HttpError(400, '创建日历关注需要明确的 calendarId 和单次事件实例 eventId。');
            }
            rule = {
              kind: 'calendar.event_time',
              calendarId: args.calendarId,
              eventId: args.eventId,
            };
          } else {
            throw new HttpError(400, '不支持的关注类型。');
          }

          const parsed = watchInput.parse({
            title: args.title,
            timezone,
            intervalMinutes: args.intervalMinutes ?? 15,
            rule,
          });
          const created = store.watches.create(parsed, { sourceRunId: run.id });
          const deadlineLocal = parsed.rule.kind === 'gmail.reply' && parsed.rule.deadlineAt !== undefined
            ? formatWatchInstant(parsed.rule.deadlineAt, timezone)
            : null;
          return {
            id: created.id,
            version: created.version,
            status: created.status,
            title: created.input.title,
            intervalMinutes: created.input.intervalMinutes,
            rule: created.input.rule,
            ...(deadlineLocal ? { deadlineLocal } : {}),
            message: '已创建待启用关注草案（尚未启用）。请前往“自动化 → 持续关注”核对并手动启用。',
          };
        });
        return { output: [{ type: 'text' as const, text: output }] };
      },
    }),
    defineTool({
      name: 'propose_follow_up', replay: 'safe', executionMode: 'sequential',
      description: 'Propose a multi-round goal for user confirmation in Automations. Never activates it. '
        + 'For check_in supply when (+30m, YYYY-MM-DD HH:mm, daily HH:mm, weekly 1,3 HH:mm or monthly 15 HH:mm), optional question. '
        + 'For gmail.reply supply threadId, sentMessageId, deadline (+3d or YYYY-MM-DD HH:mm), optional from. '
        + 'For github.issue_state supply owner, repository, number, optional deadline. For calendar.event_time supply calendarId and single eventId. '
        + 'External checks accept intervalMinutes 5,15,30,60. Clarify missing targets first.',
      parameters: obj({
        goal: str(), kind: str(), when: opt(str()), question: opt(str()), intervalMinutes: opt(int()),
        threadId: opt(str()), sentMessageId: opt(str()), from: opt(str()), deadline: opt(str()),
        owner: opt(str()), repository: opt(str()), number: opt(int()), calendarId: opt(str()), eventId: opt(str()),
      }),
      async execute(args, api) {
        const run = current(api.conversationId);
        if (!isPrivateConversationRun(store, run)) throw new HttpError(403, '无权创建关注草案。');
        const output = store.watchTool(run, api.taskId, () => {
          const timezone = store.runTimezone(run);
          const { goal, when, deadline, ...fields } = args;
          const base = () => store.scheduleContext(run);
          const source = {
            ...fields,
            ...(when !== undefined ? timing(when, timezone, base()) : {}),
            ...(deadline !== undefined ? { deadlineAt: parseWatchDeadline(deadline, timezone, base) } : {}),
          };
          const input = followUpInput.parse({ goal, timezone, source });
          const created = store.followUps.create(input, randomUUID(), run.id);
          return { ...created, message: '跟进草案尚未启用，请在自动化中确认。' };
        });
        return { output: [{ type: 'text' as const, text: output }] };
      },
    }),
  ];
}
