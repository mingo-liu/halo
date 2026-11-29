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
    const delegation = /(前台|后台)子代理/.exec(request);
    if (delegation) {
      const completed = tools.findLast((tool) => tool.toolName === 'subagent');
      if (completed?.isError) return fauxAssistantMessage('子代理未能完成，具体原因请查看任务详情。');
      if (completed) return fauxAssistantMessage(delegation[1] === '后台' ? '已安排后台调研。你可以继续聊天，结果完成后会在这里交付。' : '前台子代理已完成调研。SQLite WAL 支持读写并发，完整报告可在子代理任务中查看。');
      return fauxAssistantMessage([fauxToolCall('subagent', { mode: delegation[1] === '后台' ? 'background' : 'foreground', title: 'SQLite 独立调研', task: '调研 SQLite WAL 的并发特性并生成带来源的简报。' })], { stopReason: 'toolUse' });
    }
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
