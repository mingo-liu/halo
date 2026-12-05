import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessRequestSummary, gmailMessageId, gmailMessageMetadata } from '../apps/web/conversation/access-request-summary.ts';
import type { TimelineItem } from '../packages/contracts/index.ts';

test('mail summaries retain the query or target while omitting unused tool arguments', () => {
  assert.equal(accessRequestSummary({ tool: 'gmail_read', scope: JSON.stringify({ resource: 'search', query: 'in:inbox', id: '', pageToken: '', offset: 0 }) }), '搜索邮件：in:inbox');
  assert.equal(accessRequestSummary({ tool: 'gmail_read', scope: '{"resource":"search","query":""}' }), '搜索全部邮件');
  assert.equal(accessRequestSummary({ tool: 'gmail_read', scope: '{"resource":"thread","id":"abc123"}' }), '查看邮件会话中的邮件列表');
  assert.equal(accessRequestSummary({ tool: 'gmail_read', scope: '{"resource":"message","id":"abc123","offset":8000}' }), '读取一封邮件的正文');
});

test('only a validated Gmail message request can load saved message metadata', () => {
  assert.equal(gmailMessageId({ tool: 'gmail_read', scope: '{"resource":"message","id":"abc123"}' }), 'abc123');
  assert.equal(gmailMessageId({ tool: 'gmail_read', scope: '{"resource":"thread","id":"abc123"}' }), undefined);
  assert.equal(gmailMessageId({ tool: 'github_read', scope: '{"resource":"message","id":"abc123"}' }), undefined);
  for (const scope of ['invalid', 'null', '{"resource":"message","id":7}']) {
    assert.equal(gmailMessageId({ tool: 'gmail_read', scope }), undefined);
  }
});

test('mail metadata reuses matching completed Gmail results and ignores unrelated or incomplete results', () => {
  const result = (output: unknown, overrides: Partial<Extract<TimelineItem, { kind: 'tool' }>> = {}): TimelineItem => ({
    kind: 'tool', id: 1, callId: 'search', name: 'gmail_read', state: 'done', text: JSON.stringify(output), ...overrides,
  });
  const metadata = { id: 'abc123', subject: 'Project update', from: 'Alice <alice@example.com>' };
  const search = result({ resource: 'search', items: [{ id: 'other', subject: 'Wrong message' }, metadata] });
  assert.deepEqual(gmailMessageMetadata('abc123', [search]), metadata);
  assert.equal(gmailMessageMetadata('missing', [search]), undefined);
  const latest = { ...metadata, subject: 'Updated project' };
  assert.equal(gmailMessageMetadata('abc123', [search, result({ resource: 'message', ...latest })])?.subject, latest.subject);
  assert.deepEqual(gmailMessageMetadata('abc123', [search,
    result({ resource: 'message', ...latest }, { state: 'error' }),
    result({ resource: 'message', ...latest }, { name: 'search_web' }),
    result({ resource: 'message', ...latest }, { state: 'running' }),
    result({ resource: 'message', ...latest }, { outputTruncated: true }),
    result({}, { text: 'truncated JSON' }),
    result({ resource: 'message', id: 'abc123', subject: 7 }),
  ]), metadata);
  assert.equal(gmailMessageMetadata('abc123', [result({ resource: 'message', id: 'abc123' })]), undefined);
});

test('repository, calendar and web summaries identify the requested resource', () => {
  assert.equal(accessRequestSummary({ tool: 'github_read', scope: '{"resource":"repositories","page":1}' }), '查看仓库列表');
  assert.equal(accessRequestSummary({ tool: 'github_read', scope: '{"resource":"issues","owner":"openai","repository":"codex","page":1}' }), 'openai/codex · Issues');
  assert.equal(accessRequestSummary({ tool: 'google_calendar_read', scope: '{"resource":"calendars"}' }), '查看日历列表');
  assert.equal(accessRequestSummary({ tool: 'google_calendar_read', scope: JSON.stringify({ resource: 'events', calendarId: 'primary', timeMin: '2026-12-05T00:00:00Z', timeMax: '2026-12-06T00:00:00Z', timezone: 'Asia/Singapore' }) }), '日历：primary');
  assert.equal(accessRequestSummary({ tool: 'search_web', scope: '{"query":"SQLite WAL"}' }), 'SQLite WAL');
  assert.equal(accessRequestSummary({ tool: 'read_source', scope: '{"url":"https://sqlite.org/wal.html"}' }), 'https://sqlite.org/wal.html');
});

test('unrecognized stored scopes point to the original details instead of guessing', () => {
  for (const scope of ['invalid JSON', 'null', '[]', '{}', '{"resource":"search","query":7}', '{"resource":"unknown"}']) {
    assert.equal(accessRequestSummary({ tool: 'gmail_read', scope }), '展开详情查看操作范围');
  }
});
