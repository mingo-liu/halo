import { createHash } from 'node:crypto';
import { defineExtension, defineSignal, defineTool, hook, ToolTask } from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { source } from '../../packages/contracts/index.ts';
import type { Config } from './config.ts';
import { HttpError, required } from './errors.ts';
import type { Store } from './store.ts';

export const approvalSignal = defineSignal({ name: 'halo.approval', version: 1, schema: obj({ allowed: bool() }) });
export const approvalKey = 'decision';
const replacement = z.object({ noteId: z.uuid(), markdown: z.string().min(1).max(60_000) });
const tavilySearch = z.object({
  results: z.array(z.object({ title: z.string(), url: z.string(), content: z.string() })),
});
const tavilyExtract = z.object({ results: z.array(z.object({ url: z.string(), raw_content: z.string() })) });
const demoUrl = 'https://sqlite.org/wal.html';

function fingerprint(noteId: string, version: number, markdown: string): string {
  return createHash('sha256').update(JSON.stringify([noteId, version, markdown])).digest('hex');
}

function result(text: string) {
  const type: 'text' = 'text';
  return { output: [{ type, text }] };
}

function publicUrl(value: string): string | undefined {
  const parsed = source.shape.url.safeParse(value);
  if (!parsed.success) return undefined;
  const url = new URL(parsed.data);
  const host = url.hostname;
  if (url.username || url.password || url.port || !host.includes('.') || host.endsWith('.local')
    || host.startsWith('[') || /^[\d.]+$/.test(host)) return undefined;
  return url.href;
}

export function haloTools(store: Store, config: Config) {
  function currentRun(conversationId: number) {
    const run = required(store.activeByPiId(conversationId), '当前任务已经结束。');
    if (run.cancelRequested) throw new HttpError(409, '任务正在停止。');
    return run;
  }

  async function tavily<T>(endpoint: 'search' | 'extract', body: object, parser: z.ZodType<T>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(18_000);
    const response = await fetch(`https://api.tavily.com/${endpoint}`, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${config.searchKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`公开资料服务返回 HTTP ${response.status}。`);
    return parser.parse(await response.json());
  }

  const search = defineTool({
    name: 'search_web',
    description: 'Search the public web. Send only public keywords, never private profile or note data. Prefer official sources.',
    parameters: obj({ query: str({ minLength: 1, maxLength: 500 }) }),
    async execute({ query }, api, context) {
      const run = currentRun(api.conversationId);
      const results = config.demo
        ? [{ title: 'SQLite Write-Ahead Logging', url: demoUrl, content: '演示来源。SQLite WAL 允许读写并发。' }]
        : (await tavily('search', { query, max_results: 6, search_depth: 'basic' }, tavilySearch, context.abortSignal)).results;
      const now = Date.now();
      const items = results.flatMap((item) => {
        const url = publicUrl(item.url);
        return url ? [{ title: item.title.slice(0, 200), url, accessedAt: now, excerpt: item.content.slice(0, 1100) }] : [];
      });
      store.storeSources(run.id, items);
      return result(JSON.stringify(items));
    },
  });
  const read = defineTool({
    name: 'read_source',
    description: 'Read the text of a public URL previously returned by search_web for this task.',
    parameters: obj({ url: str({ maxLength: 2000 }) }),
    async execute({ url }, api, context) {
      const run = currentRun(api.conversationId);
      const choice = required(store.findSource(run.id, publicUrl(url) ?? ''), '请先通过公开搜索获得此链接。');
      const text = config.demo
        ? '演示正文。WAL 文件保存尚未写回数据库主文件的更改。'
        : (await tavily('extract', { urls: [choice.url], extract_depth: 'basic', timeout: 12 }, tavilyExtract, context.abortSignal))
          .results[0]?.raw_content.slice(0, 12_000);
      if (!text) return { ...result(`无法读取公开来源 ${choice.title}`), isError: true };
      store.storeSources(run.id, [{ ...choice, accessedAt: Date.now() }]);
      return result(JSON.stringify({ ...choice, content: text }));
    },
  });
  const report = defineTool({
    name: 'create_report',
    description: 'Save a Markdown report for this task. Pass source URLs returned by search_web. Use a newline-separated URL list, or an empty string if there are no external sources.',
    parameters: obj({ title: str({ minLength: 1, maxLength: 120 }), markdown: str({ minLength: 1, maxLength: 60_000 }), sources: str({ maxLength: 16_000 }) }),
    replay: 'safe',
    async execute(args, api) {
      const previous = store.toolReceipt(api.taskId);
      if (previous !== undefined) return result(previous);
      const run = currentRun(api.conversationId);
      return result(store.createReport({
        runId: run.id, taskId: api.taskId, title: args.title.trim() || 'Halo 报告',
        markdown: args.markdown, urls: args.sources.split('\n').map((url) => url.trim()).filter(Boolean),
      }));
    },
  });
  const replace = defineTool({
    name: 'replace_note',
    description: 'Request explicit owner approval to replace an existing Halo note with new Markdown. Use a note ID supplied in the workspace context.',
    parameters: obj({ noteId: str(), markdown: str({ minLength: 1, maxLength: 60_000 }) }),
    replay: 'safe',
    executionMode: 'sequential',
    async execute(args, api) {
      const previous = store.toolReceipt(api.taskId);
      if (previous !== undefined) return result(previous);
      const target = required(store.approvalForTask(api.taskId));
      const run = currentRun(api.conversationId);
      return result(store.replaceNote({
        taskId: api.taskId, runId: run.id,
        digest: fingerprint(args.noteId, target.version, args.markdown),
      }));
    },
  });

  return defineExtension({
    name: 'halo',
    tools: [search, read, report, replace],
    hooks: [hook(ToolTask, {
      beforeTool(call, api) {
        if (store.toolReceipt(api.taskId) !== undefined) return undefined;
        const run = currentRun(api.conversationId);
        if (!store.reserveTool(run.id, api.taskId)) return { block: '本任务的工具调用预算已用完。' };
        if (call.name !== 'replace_note') return undefined;
        const args = replacement.parse(call.arguments);
        const target = required(store.getNote(args.noteId), '找不到要覆盖的笔记。');
        const existing = store.approvalForTask(api.taskId);
        const digest = fingerprint(args.noteId, existing?.version ?? target.version, args.markdown);
        const decision = existing ?? store.createApproval({
          runId: run.id, taskId: api.taskId, note: target, digest, after: args.markdown,
          expiresAt: Date.now() + 86_400_000,
        });
        if (decision.digest !== digest || decision.expiresAt <= Date.now()) return { block: '此修改的确认已失效。' };
        if (decision.status === 'approved') return undefined;
        if (decision.status !== 'pending') return { block: '用户未批准此项修改。' };
        return { sleep: { signals: [approvalSignal.key(approvalKey)], until: decision.expiresAt } };
      },
    })],
  });
}
