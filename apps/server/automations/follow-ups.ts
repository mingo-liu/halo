import type { FollowUp, FollowUpInput, ScheduleInput, WatchInput } from '../../../packages/contracts/index.ts';
import { HttpError } from '../errors.ts';
import { nextOccurrence } from '../schedules.ts';

export function checkInPlan(input: FollowUpInput): ScheduleInput {
  const { source, goal, timezone } = input;
  if (source.kind !== 'check_in') throw new Error('Expected a personal check-in');
  return { kind: 'reminder', title: goal, prompt: source.question || goal, enabled: true, timezone,
    time: source.time, period: source.period };
}

export function watchPlan(input: FollowUpInput): WatchInput {
  const { goal: title, timezone, source } = input;
  if (source.kind === 'check_in') throw new Error('Expected an external follow-up');
  const { intervalMinutes, ...rule } = source;
  if (rule.kind === 'github.issue_state') delete rule.deadlineAt;
  return { title, timezone, intervalMinutes, rule };
}

export function nextDue(input: FollowUpInput, now: number) {
  const source = input.source;
  if (source.kind === 'check_in') return nextOccurrence(checkInPlan(input), now);
  if (source.kind === 'calendar.event_time') return null;
  return source.deadlineAt ?? null;
}

export function conflict(): never {
  throw new HttpError(409, '跟进状态已改变，请刷新后重试。');
}

export function continueSource(item: FollowUp, deadline: number | undefined, now: number): FollowUp['source'] {
  const source = item.source;
  if (!item.canContinue || item.status !== 'active' || item.phase !== 'needs_review') conflict();
  if (deadline !== undefined && deadline <= now) throw new HttpError(400, '请选择未来的执行时间。');
  if (source.kind === 'gmail.reply' || source.kind === 'github.issue_state') {
    const deadlineAt = deadline ?? (source.deadlineAt && source.deadlineAt > now ? source.deadlineAt : undefined);
    if (source.kind === 'github.issue_state') return { ...source, deadlineAt };
    if (!deadlineAt) throw new HttpError(400, '请选择未来的执行时间。');
    return { ...source, deadlineAt };
  }
  if (source.kind === 'check_in' && source.period.kind === 'once') {
    if (!deadline) throw new HttpError(400, '请选择未来的执行时间。');
    return { ...source, period: { kind: 'once', at: deadline } };
  }
  if (deadline !== undefined) throw new HttpError(400, '输入无效。');
  return source;
}
