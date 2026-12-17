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
  assert.equal(accessRequestSummary({ tool: 'figma__get_file_summary', scope: '{"fileKey":"Abc123"}' }), 'Figma 文件：Abc123');
  assert.equal(accessRequestSummary({ tool: 'figma__get_node', scope: '{"fileKey":"Abc123","nodeId":"1:2"}' }), 'Figma 节点：Abc123 · 1:2');
  assert.equal(accessRequestSummary({ tool: 'figma__list_comments', scope: '{"fileKey":"Abc123"}' }), 'Figma 评论列表：Abc123');
  assert.equal(accessRequestSummary({ tool: 'figma__export_node_image', scope: '{"fileKey":"Abc123","nodeId":"1:2","format":"svg","scale":2}' }), '导出 Figma 图片：Abc123 · 1:2（SVG）');
  assert.equal(accessRequestSummary({ tool: 'figma__post_comment', scope: '{"fileKey":"Abc123","message":"Looks good"}' }), '发布 Figma 评论（Abc123）：Looks good');
  assert.equal(accessRequestSummary({ tool: 'figma__post_comment', scope: '{"fileKey":"Abc123","nodeId":"1:2","message":"Check spacing"}' }), '在 Figma 节点评论（Abc123 · 1:2）：Check spacing');
  assert.equal(accessRequestSummary({ tool: 'figma__post_comment', scope: '{"fileKey":"Abc123","commentId":"c99","message":"Done"}' }), '回复 Figma 评论（Abc123）：Done');
  assert.equal(accessRequestSummary({ tool: 'feishu__search_documents', scope: '{"query":"Q4 规划"}' }), '搜索飞书文档：Q4 规划');
  assert.equal(accessRequestSummary({ tool: 'feishu__get_document', scope: '{"documentId":"doxcn123"}' }), '读取飞书文档：doxcn123');
  assert.equal(accessRequestSummary({ tool: 'feishu__list_wiki_spaces', scope: '{}' }), '查看飞书知识库列表');
  assert.equal(accessRequestSummary({ tool: 'feishu__list_wiki_nodes', scope: '{"spaceId":"7001"}' }), '查看飞书知识库节点：7001');
  assert.equal(accessRequestSummary({ tool: 'feishu__list_chats', scope: '{}' }), '查看飞书会话列表');
  assert.equal(accessRequestSummary({ tool: 'feishu__list_messages', scope: '{"chatId":"oc_123"}' }), '读取飞书会话消息：oc_123');
  assert.equal(
    accessRequestSummary({ tool: 'feishu__send_message', scope: JSON.stringify({ receiveId: 'oc_123', receiveIdType: 'chat_id', text: '项目进度已更新' }) }),
    '发送飞书消息至 oc_123：项目进度已更新',
  );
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

test('Google Drive, Docs, and Sheets summaries and write-tool detection work accurately', () => {
  assert.equal(accessRequestSummary({ tool: 'drive__list_files', scope: JSON.stringify({ query: 'roadmap' }) }), '搜索云端硬盘：roadmap');
  assert.equal(accessRequestSummary({ tool: 'drive__list_files', scope: JSON.stringify({ folderId: 'folder_1' }) }), '查看云端硬盘文件夹：folder_1');
  assert.equal(accessRequestSummary({ tool: 'drive__list_files', scope: '{}' }), '查看云端硬盘文件列表');
  assert.equal(accessRequestSummary({ tool: 'drive__get_file', scope: JSON.stringify({ fileId: 'file_1' }) }), '读取云端硬盘文件：file_1');
  assert.equal(accessRequestSummary({ tool: 'drive__create_folder', scope: JSON.stringify({ name: 'Reports' }) }), '新建云端硬盘文件夹：Reports');
  assert.equal(accessRequestSummary({ tool: 'drive__create_text_file', scope: JSON.stringify({ name: 'notes.md', content: 'hi' }) }), '新建云端硬盘文件：notes.md');
  assert.equal(accessRequestSummary({ tool: 'drive__update_file_metadata', scope: JSON.stringify({ fileId: 'file_1', name: 'Renamed' }) }), '更新云端硬盘文件：Renamed');
  assert.equal(accessRequestSummary({ tool: 'drive__update_file_metadata', scope: JSON.stringify({ fileId: 'file_1', description: 'desc' }) }), '更新云端硬盘文件信息：file_1');
  assert.equal(accessRequestSummary({ tool: 'docs__get_document', scope: JSON.stringify({ documentId: 'doc_1' }) }), '读取 Google Docs 文档：doc_1');
  assert.equal(accessRequestSummary({ tool: 'docs__create_document', scope: JSON.stringify({ title: 'Spec' }) }), '新建 Google Docs 文档：Spec');
  assert.equal(accessRequestSummary({ tool: 'docs__append_text', scope: JSON.stringify({ documentId: 'doc_1', text: 'more' }) }), '向 Google Docs 文档追加内容：doc_1');
  assert.equal(accessRequestSummary({ tool: 'docs__replace_text', scope: JSON.stringify({ documentId: 'doc_1', containsText: 'a', replaceText: 'b' }) }), '替换 Google Docs 文档内容：doc_1');
  assert.equal(accessRequestSummary({ tool: 'sheets__get_spreadsheet', scope: JSON.stringify({ spreadsheetId: 'sheet_1' }) }), '读取 Google Sheets 表格信息：sheet_1');
  assert.equal(accessRequestSummary({ tool: 'sheets__read_range', scope: JSON.stringify({ spreadsheetId: 'sheet_1', range: 'Sheet1!A1:C5' }) }), '读取表格范围：Sheet1!A1:C5');
  assert.equal(accessRequestSummary({ tool: 'sheets__create_spreadsheet', scope: JSON.stringify({ title: 'Budget' }) }), '新建 Google Sheets 表格：Budget');
  assert.equal(accessRequestSummary({ tool: 'sheets__update_range', scope: JSON.stringify({ spreadsheetId: 'sheet_1', range: 'Sheet1!A1', values: [['x']] }) }), '更新表格范围：Sheet1!A1');
  assert.equal(accessRequestSummary({ tool: 'sheets__append_rows', scope: JSON.stringify({ spreadsheetId: 'sheet_1', range: 'Sheet1!A:B', values: [['a', 1]] }) }), '向表格追加数据：Sheet1!A:B');

  assert.equal(isConnectorWriteTool('drive__create_folder'), true);
  assert.equal(isConnectorWriteTool('docs__append_text'), true);
  assert.equal(isConnectorWriteTool('sheets__update_range'), true);
  assert.equal(isConnectorWriteTool('figma__post_comment'), true);
  assert.equal(isConnectorWriteTool('slack__send_message'), true);
  assert.equal(isConnectorWriteTool('feishu__send_message'), true);
  assert.equal(isConnectorWriteTool('drive__list_files'), false);
  assert.equal(isConnectorWriteTool('docs__get_document'), false);
  assert.equal(isConnectorWriteTool('sheets__read_range'), false);
  assert.equal(isConnectorWriteTool('figma__get_file_summary'), false);
  assert.equal(isConnectorWriteTool('feishu__search_documents'), false);
});
