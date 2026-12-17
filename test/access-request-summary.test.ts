import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessRequestSummary, gmailMessageId, gmailMessageMetadata, isConnectorWriteTool } from '../apps/web/conversation/access-request-summary.ts';
import type { TimelineItem } from '../packages/contracts/index.ts';

test('mail summaries retain the query or target for fine-grained Gmail MCP tools', () => {
  assert.equal(accessRequestSummary({ tool: 'gmail__search_messages', scope: JSON.stringify({ query: 'in:inbox' }) }), '搜索邮件：in:inbox');
  assert.equal(accessRequestSummary({ tool: 'gmail__search_messages', scope: '{"query":""}' }), '搜索全部邮件');
  assert.equal(accessRequestSummary({ tool: 'gmail__get_thread', scope: '{"id":"abc123"}' }), '查看邮件会话中的邮件列表');
  assert.equal(accessRequestSummary({ tool: 'gmail__get_message', scope: '{"id":"abc123","offset":8000}' }), '读取一封邮件的正文');
});

test('only a validated Gmail message request can load saved message metadata', () => {
  assert.equal(gmailMessageId({ tool: 'gmail__get_message', scope: '{"id":"abc123"}' }), 'abc123');
  assert.equal(gmailMessageId({ tool: 'gmail__get_thread', scope: '{"id":"abc123"}' }), undefined);
  assert.equal(gmailMessageId({ tool: 'github__list_repositories', scope: '{"id":"abc123"}' }), undefined);
  for (const scope of ['invalid', 'null', '{"id":7}']) {
    assert.equal(gmailMessageId({ tool: 'gmail__get_message', scope }), undefined);
  }
});

test('mail metadata reuses matching completed Gmail results and ignores unrelated or incomplete results', () => {
  const result = (output: unknown, overrides: Partial<Extract<TimelineItem, { kind: 'tool' }>> = {}): TimelineItem => ({
    kind: 'tool', id: 1, callId: 'search', name: 'gmail__search_messages', state: 'done', text: JSON.stringify(output), ...overrides,
  });
  const metadata = { id: 'abc123', subject: 'Project update', from: 'Alice <alice@example.com>' };
  const search = result({ resource: 'search', items: [{ id: 'other', subject: 'Wrong message' }, metadata] });
  assert.deepEqual(gmailMessageMetadata('abc123', [search]), metadata);
  assert.equal(gmailMessageMetadata('missing', [search]), undefined);
  const latest = { ...metadata, subject: 'Updated project' };
  assert.equal(gmailMessageMetadata('abc123', [search, result({ resource: 'message', ...latest }, { name: 'gmail__get_message' })])?.subject, latest.subject);
  assert.deepEqual(gmailMessageMetadata('abc123', [search,
    result({ resource: 'message', ...latest }, { name: 'gmail__get_message', state: 'error' }),
    result({ resource: 'message', ...latest }, { name: 'search_web' }),
    result({ resource: 'message', ...latest }, { name: 'gmail__get_message', state: 'running' }),
    result({ resource: 'message', ...latest }, { name: 'gmail__get_message', outputTruncated: true }),
    result({}, { text: 'truncated JSON' }),
    result({ resource: 'message', id: 'abc123', subject: 7 }, { name: 'gmail__get_message' }),
  ]), metadata);
  assert.equal(gmailMessageMetadata('abc123', [result({ resource: 'message', id: 'abc123' }, { name: 'gmail__get_message' })]), undefined);
});

test('repository, calendar and web summaries identify the requested resource', () => {
  assert.equal(accessRequestSummary({ tool: 'github__list_repositories', scope: '{"page":1}' }), '查看仓库列表');
  assert.equal(accessRequestSummary({ tool: 'github__list_issues', scope: '{"owner":"openai","repository":"codex","page":1}' }), 'openai/codex · Issues');
  assert.equal(accessRequestSummary({ tool: 'calendar__list_calendars', scope: '{}' }), '查看日历列表');
  assert.equal(accessRequestSummary({ tool: 'calendar__list_events', scope: JSON.stringify({ calendarId: 'primary', timeMin: '2026-12-05T00:00:00Z', timeMax: '2026-12-06T00:00:00Z', timezone: 'Asia/Singapore' }) }), '日历：primary');
  assert.equal(accessRequestSummary({ tool: 'search_web', scope: '{"query":"SQLite WAL"}' }), 'SQLite WAL');
  assert.equal(accessRequestSummary({ tool: 'read_source', scope: '{"url":"https://sqlite.org/wal.html"}' }), 'https://sqlite.org/wal.html');
});

test('unrecognized stored scopes point to the original details instead of guessing', () => {
  for (const scope of ['invalid JSON', 'null', '[]', '{}', '{"id":7}', '{"unknown":"x"}']) {
    assert.equal(accessRequestSummary({ tool: 'gmail__get_message', scope }), '展开详情查看操作范围');
  }
});

test('Slack read and write summaries format channel, query, and message preview', () => {
  assert.equal(accessRequestSummary({ tool: 'slack__list_channels', scope: '{}' }), '查看 Slack 频道列表');
  assert.equal(accessRequestSummary({ tool: 'slack__get_channel_history', scope: JSON.stringify({ channelId: 'C123' }) }), '频道：C123');
  assert.equal(accessRequestSummary({ tool: 'slack__get_thread_replies', scope: JSON.stringify({ channelId: 'C123', threadTs: '1700000000.000100' }) }), '频道 C123 · 线索回复');
  assert.equal(accessRequestSummary({ tool: 'slack__search_messages', scope: JSON.stringify({ query: 'deploy' }) }), '搜索 Slack 消息：deploy');
  assert.equal(accessRequestSummary({ tool: 'slack__send_message', scope: JSON.stringify({ channelId: 'C123', text: 'Hello team' }) }), '向频道 C123 发送消息：Hello team');
  assert.equal(accessRequestSummary({ tool: 'slack__send_message', scope: JSON.stringify({ channelId: 'C123', text: 'Replying in thread', threadTs: '1700000000.000100' }) }), '向频道 C123 线索回复：Replying in thread');
  assert.equal(isConnectorWriteTool('slack__send_message'), true);
  assert.equal(isConnectorWriteTool('slack__list_channels'), false);
});
