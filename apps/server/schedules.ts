import { Temporal } from '@js-temporal/polyfill';
import type { ScheduleInput } from '../../packages/contracts/index.ts';

export function nextOccurrence(input: ScheduleInput, after: number): number {
  const local = Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(input.timezone);
  const time = Temporal.PlainTime.from(input.time);
  for (let offset = 0; offset <= 14; offset += 1) {
    const date = local.toPlainDate().add({ days: offset });
    if (input.period.kind === 'weekly' && date.dayOfWeek !== input.period.weekday) continue;
    const expected = date.toPlainDateTime(time);
    const candidate = expected.toZonedDateTime(input.timezone, { disambiguation: 'earlier' });
    if (candidate.toPlainDateTime().equals(expected) && candidate.epochMilliseconds > after) {
      return candidate.epochMilliseconds;
    }
  }
  throw new Error('Unable to calculate the next scheduled occurrence.');
}
