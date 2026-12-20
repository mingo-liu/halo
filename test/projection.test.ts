import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai';
import type { ConversationId, ConversationView, EntryId, EntryRecord, JsonObject } from '@earendil-works/pi-durable';
import { textOf, timeline } from '../apps/server/agent/projection.ts';

const conversationId = 1 as ConversationId;
const zeroUsage: AssistantMessage['usage'] = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function entry(id: number, kind: string, model: readonly Message[], data?: EntryRecord['data']): EntryRecord {
  return { id: id as EntryId, conversationId, kind, model, ...(data !== undefined ? { data } : {}) };
}

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant', content, timestamp: 1_000, stopReason: 'stop',
    api: 'openai-completions', provider: 'test', model: 'test-model', usage: zeroUsage,
  };
}

function toolResult(toolCallId: string, toolName: string, text: string, isError = false, details?: ToolResultMessage['details']): ToolResultMessage {
  return {
    role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }],
    isError, timestamp: 1_000, ...(details !== undefined ? { details } : {}),
  };
}

function liveView(liveDoc: JsonObject): ConversationView {
  return { conversation: { id: conversationId }, entries: [], docs: { 'pi.live': liveDoc } };
}

test('textOf extracts and joins text parts while ignoring non-text items', () => {
  assert.equal(textOf([
    { type: 'text', text: 'Hello ' },
    { type: 'image', data: 'abc', mimeType: 'image/png' },
    { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
    { type: 'text', text: 'world' },
    { type: 'text', text: 123 },
    null,
    'raw',
  ]), 'Hello world');
  assert.equal(textOf([]), '');
});

test('timeline projects user inputs with attachments, assistant text, and background task deliveries', () => {
  const fileId = randomUUID();
  const taskId = randomUUID();
  const childRunId = randomUUID();
  const attachmentItem = { id: fileId, name: 'report.pdf', mediaType: 'application/pdf', size: 2048 };
  const entries: EntryRecord[] = [
    entry(
      10,
      'halo.input',
      [{ role: 'user', content: 'Summarize report.pdf', timestamp: 1_000 }],
      { text: 'Summarize report.pdf', attachments: [attachmentItem], input: { id: 3, after: 9 } },
    ),
    entry(
      11,
      'pi.assistant',
      [assistant([{ type: 'text', text: 'Working on it.' }])],
    ),
    entry(
      12,
      'halo.background-result',
      [assistant([{ type: 'text', text: 'Background task finished.' }])],
      { id: taskId, title: 'Deep research', childRunId },
    ),
  ];

  assert.deepEqual(timeline(entries), [
    {
      kind: 'message', role: 'user', id: 10, text: 'Summarize report.pdf',
      attachments: [attachmentItem], input: { id: 3, after: 9 },
    },
    { kind: 'message', role: 'assistant', id: 11, text: 'Working on it.' },
    {
      kind: 'message', role: 'assistant', id: 12, text: 'Background task finished.',
      backgroundTask: { id: taskId, title: 'Deep research', childRunId },
    },
  ]);
});

test('timeline projects in-progress running and waiting tool calls from pi.live', () => {
  const entries: EntryRecord[] = [
    entry(20, 'pi.assistant', [assistant([
      { type: 'toolCall', id: 'call-run', name: 'bash', arguments: { command: 'npm test' } },
      { type: 'toolCall', id: 'call-wait', name: 'write_note', arguments: { title: 'Draft' } },
      { type: 'toolCall', id: 'call-sleep', name: 'delegate', arguments: { title: 'Subtask' } },
      { type: 'toolCall', id: 'call-done-live', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'toolCall', id: 'call-settled', name: 'read', arguments: { path: 'b.ts' } },
    ])]),
    entry(21, 'pi.tool', [toolResult('call-settled', 'read', 'file content')]),
  ];

  const live = liveView({
    tools: [
      {
        callId: 'call-run', name: 'bash', status: 'running', output: 'running tests...',
        details: { cwd: '/workspace' }, droppedBytes: 128,
      },
      { callId: 'call-wait', name: 'write_note', status: 'waiting', output: 'awaiting approval' },
      { callId: 'call-sleep', name: 'delegate', status: 'sleeping', droppedLines: 4 },
      { callId: 'call-done-live', name: 'read', status: 'done', output: 'ignored' },
      { callId: 'call-settled', name: 'read', status: 'running', output: 'stale' },
    ],
  });

  assert.deepEqual(timeline(entries, live), [
    {
      kind: 'tool', id: 20, callId: 'call-run', name: 'bash', state: 'running',
      text: 'running tests...', arguments: { command: 'npm test' },
      shell: { command: 'npm test', cwd: '/workspace' }, outputTruncated: true,
    },
    {
      kind: 'tool', id: 20, callId: 'call-wait', name: 'write_note', state: 'waiting',
      text: 'awaiting approval', arguments: { title: 'Draft' }, outputTruncated: false,
    },
    {
      kind: 'tool', id: 20, callId: 'call-sleep', name: 'delegate', state: 'waiting',
      text: '', arguments: { title: 'Subtask' }, outputTruncated: true,
    },
    {
      kind: 'tool', id: 21, callId: 'call-settled', name: 'read', state: 'done',
      text: 'file content', arguments: { path: 'b.ts' }, outputTruncated: false,
    },
  ]);
});

test('timeline projects settled done/error tool results and bash shell metadata across callEntries', () => {
  const callEntries: EntryRecord[] = [
    entry(30, 'pi.assistant', [assistant([
      { type: 'toolCall', id: 'call-bash', name: 'bash', arguments: { command: 'cat big.log' } },
      { type: 'toolCall', id: 'call-fail', name: 'bash', arguments: { command: 'exit 2' } },
    ])]),
  ];

  const entries: EntryRecord[] = [
    entry(31, 'pi.tool', [
      toolResult('call-bash', 'bash', 'first lines...', false, {
        cwd: '/workspace', exitCode: 0, outputTruncated: true, fullOutputPath: '/tmp/out.log',
      }),
    ]),
    entry(32, 'pi.tool', [
      toolResult('call-fail', 'bash', 'command failed', true, { exitCode: 2, outputTruncated: false }),
    ]),
  ];

  assert.deepEqual(timeline(entries, undefined, callEntries), [
    {
      kind: 'tool', id: 31, callId: 'call-bash', name: 'bash', state: 'done',
      text: 'first lines...', arguments: { command: 'cat big.log' },
      shell: { command: 'cat big.log', cwd: '/workspace', exitCode: 0, outputTruncated: true, fullOutputPath: '/tmp/out.log' },
      outputTruncated: true,
    },
    {
      kind: 'tool', id: 32, callId: 'call-fail', name: 'bash', state: 'error',
      text: 'command failed', arguments: { command: 'exit 2' },
      shell: { command: 'exit 2', exitCode: 2, outputTruncated: false },
      outputTruncated: false,
    },
  ]);
});

test('invalid optional metadata does not hide readable messages or tool results', () => {
  const rows = [
    entry(1, 'halo.background-result', [assistant([{ type: 'text', text: 'delivered' }])], { id: 'invalid' }),
    entry(2, 'pi.assistant', [assistant([{ type: 'toolCall', id: 'call', name: 'read', arguments: { offset: Infinity } }])]),
    entry(3, 'pi.tool', [toolResult('call', 'read', 'result')]),
  ];
  assert.deepEqual(timeline(rows), [
    { kind: 'message', role: 'assistant', id: 1, text: 'delivered' },
    { kind: 'tool', id: 3, callId: 'call', name: 'read', state: 'done', text: 'result', outputTruncated: false },
  ]);
});
