import { Temporal } from '@js-temporal/polyfill';
import type { ScheduleInput } from '../../packages/contracts/index.ts';
import { HttpError } from './errors.ts';

export function relativeAmount(value: string, unit: string): number {
  const amount = Number(value);
  const limit = unit === 'd' ? 365 : unit === 'h' ? 8760 : 525600;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > limit) {
    throw new HttpError(400, '相对时间必须为正整数且不能超过 365 天。');
  }
  return amount;
}

export function localAt(at: number, zone: string) {
  return Temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
}

export function absoluteTime(date: string, time: string, zone: string) {
  try {
    return Temporal.PlainDateTime.from(date + 'T' + time).toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
  } catch {
    throw new HttpError(400, '请选择有效且无歧义的本地时间。');
  }
}

export function nextOccurrence(input: ScheduleInput, after: number): number | null {
  const { period, timezone, endAt } = input;
  const within = (at: number) => endAt != null && at > endAt ? null : at;
  if (period.kind === 'once') return period.at > after ? within(period.at) : null;
  const start = localAt(after, timezone).toPlainDate();
  const time = Temporal.PlainTime.from(input.time);
  // Monthly dates can skip short months and a DST gap.
  for (let offset = 0; offset <= 370; offset++) {
    const date = start.add({ days: offset });
    if (period.kind === 'weekly' && date.dayOfWeek !== period.weekday) continue;
    if (period.kind === 'weekdays' && !period.days.includes(date.dayOfWeek)) continue;
    if (period.kind === 'monthly' && date.day !== (period.day === 'last' ? date.daysInMonth : period.day)) continue;
    const expected = date.toPlainDateTime(time);
    const candidate = expected.toZonedDateTime(timezone, { disambiguation: 'earlier' });
    if (candidate.toPlainDateTime().equals(expected) && candidate.epochMilliseconds > after) {
      return within(candidate.epochMilliseconds);
    }
  }
  throw new HttpError(400, '无法计算下次执行时间。');
}

export function preview(input: ScheduleInput, start: number, until = Infinity, limit = 5) {
  const times: number[] = [];
  let cursor = start - 1;
  while (times.length < limit) {
    const next = nextOccurrence(input, cursor);
    if (next === null || next > until) break;
    times.push(next);
    cursor = next;
  }
  return times;
}

export function due(input: ScheduleInput, first: number, now: number) {
  const cutoff = now - 86_400_000;
  if (input.period.kind === 'once') {
    return { at: first, next: null, skipped: first < cutoff && input.kind !== 'reminder' };
  }
  const latest = first < cutoff ? nextOccurrence(input, cutoff - 1) : first;
  if (latest === null || latest > now) return { at: first, next: latest, skipped: true };
  let at = latest;
  let next = nextOccurrence(input, at);
  while (next !== null && next <= now) {
    at = next;
    next = nextOccurrence(input, at);
  }
  return { at, next, skipped: false };
}
