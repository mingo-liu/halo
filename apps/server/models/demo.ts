import { setTimeout } from 'node:timers/promises';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import type { Provider } from '@earendil-works/pi-ai/models';
import type { TranscriptContext } from '@earendil-works/pi-ai';

const report = {
  title: '公开资料调研简报',
  markdown: '## 调研简报\n\n这是 Halo 的演示产物。SQLite WAL 支持读写并发。\n\n[官方文档](https://sqlite.org/wal.html)',
  sources: 'https://sqlite.org/wal.html',
};
const notePattern = /(?:replace note|更新笔记|覆盖笔记)\s+([a-f0-9-]{36})(?:\s+([\s\S]+))?/i;

export function createDemoProvider(): Provider {
  const demo = fauxProvider({ tokensPerSecond: 120 });
  function plan({ messages }: TranscriptContext) {
    const index = messages.findLastIndex((message) => message.role === 'user');
    const user = messages[index];
    const request = user?.role === 'user' && typeof user.content === 'string' ? user.content : '';
    const tools = messages.slice(index + 1).filter((message) => message.role === 'toolResult');
    const revision = notePattern.exec(request);
    const last = tools.at(-1);
    if (last?.toolName === 'replace_note') {
      return fauxAssistantMessage(last.isError ? '笔记保持原样。你可以在任务记录中查看操作结果。' : '已处理笔记修改请求。');
    }
    if (revision?.[1]) return fauxAssistantMessage(
      [fauxToolCall('replace_note', { noteId: revision[1], markdown: revision[2] ?? '更新后的演示笔记。' })],
      { stopReason: 'toolUse' },
    );
    if (last?.isError) return fauxAssistantMessage('工具执行遇到了问题，详细信息见任务时间线。');
    switch (last?.toolName) {
      case 'search_web':
        return fauxAssistantMessage(
          [fauxToolCall('read_source', { url: 'https://sqlite.org/wal.html' })], { stopReason: 'toolUse' },
        );
      case 'read_source':
        return fauxAssistantMessage([fauxToolCall('create_report', report)], { stopReason: 'toolUse' });
      case 'create_report':
        return fauxAssistantMessage('简报已就绪。\n\nSQLite 的 WAL 模式允许读写并行。你可以在任务详情查看来源、下载报告或存为笔记。');
      default:
        return fauxAssistantMessage(
          [fauxToolCall('search_web', { query: 'SQLite write-ahead logging official documentation' })], { stopReason: 'toolUse' },
        );
    }
  }
  return {
    ...demo.provider,
    streamSimple(model, transcript, options) {
      demo.appendResponses([async (_context, streamOptions) => {
        await setTimeout(260, undefined, { signal: streamOptions?.signal });
        return plan(transcript);
      }]);
      return demo.provider.streamSimple(model, transcript, options);
    },
  };
}
