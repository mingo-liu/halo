import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  calendarEventTimeRule,
  calendarListEventsArgs,
  sheetsAppendRowsArgs,
  sheetsReadRangeArgs,
  sheetsUpdateRangeArgs,
} from '../packages/contracts/index.ts';

test('Calendar tools and watches reject dot segments while allowing dotted IDs', () => {
  const query = {
    calendarId: 'team@example.com',
    timeMin: '2026-12-01T00:00:00Z',
    timeMax: '2026-12-02T00:00:00Z',
    timezone: 'UTC',
  };
  const rule = { kind: 'calendar.event_time', calendarId: query.calendarId, eventId: 'event.1' };
  calendarListEventsArgs.parse(query);
  calendarEventTimeRule.parse(rule);
  for (const segment of ['.', '..', ' .. ']) {
    assert.equal(calendarListEventsArgs.safeParse({ ...query, calendarId: segment }).success, false);
    assert.equal(calendarEventTimeRule.safeParse({ ...rule, calendarId: segment }).success, false);
    assert.equal(calendarEventTimeRule.safeParse({ ...rule, eventId: segment }).success, false);
  }
});

test('Sheets rejects dot segments for reads, updates and appends while allowing dotted sheet names', () => {
  for (const schema of [sheetsReadRangeArgs, sheetsUpdateRangeArgs, sheetsAppendRowsArgs]) {
    const args = schema === sheetsReadRangeArgs ? { spreadsheetId: 'sheet' } : { spreadsheetId: 'sheet', values: [[1]] };
    schema.parse({ ...args, range: "'Q1.2026'!A1:B2" });
    for (const range of ['.', '..', ' . ']) {
      assert.equal(schema.safeParse({ ...args, range }).success, false);
    }
  }
});
