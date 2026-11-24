import { createHash } from 'node:crypto';
import { defineExtension, defineSignal, defineTool, hook, ToolTask } from '@earendil-works/pi-durable';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import type { Config } from './config.ts';
import { HttpError, required } from './errors.ts';
import { publicSourceUrl, searchWithModel } from './model-search.ts';
import type { Store } from './store.ts';

export const approvalSignal = defineSignal({ name: 'halo.approval', version: 1, schema: obj({ allowed: bool() }) });
export const approvalKey = 'decision';
const replacement = z.object({ noteId: z.uuid(), markdown: z.string().min(1).max(60_000) });
const demoUrl = 'https://sqlite.org/wal.html';

function fingerprint(noteId: string, version: number, markdown: string): string {
  return createHash('sha256').update(JSON.stringify([noteId, version, markdown])).digest('hex');
}

function result(text: string) {
  const type: 'text' = 'text';
  return { output: [{ type, text }] };
}

export function haloTools(store: Store, config: Config) {
  function currentRun(conversationId: number) {
    const run = required(store.activeByPiId(conversationId), '当前任务已经结束。');
    if (run.cancelRequested) throw new HttpError(409, '任务正在停止。');
    return run;
  }

  const search = defineTool({
    name: 'search_web',
    description: 'Use the model service’s native web search to find and read public sources. Send only public keywords, never private profile or note data. Prefer official sources.',
    parameters: obj({ query: str({ minLength: 1, maxLength: 500 }) }),
    async execute({ query }, api, context) {
      const run = currentRun(api.conversationId);
      const findings = config.demo ? {
        text: '演示来源。SQLite WAL 允许读写并发。',
        sources: [{ title: 'SQLite Write-Ahead Logging', url: demoUrl, accessedAt: Date.now() }],
      } : await searchWithModel(config, query, context.abortSignal);
      store.storeSources(run.id, findings.sources);
      return result(JSON.stringify(findings));
    },
  });
  const read = defineTool({
    name: 'read_source',
    description: 'Ask the model service to read a public page previously returned by search_web. Use only for details beyond the original search findings.',
    parameters: obj({ url: str({ maxLength: 2000 }) }),
    async execute({ url }, api, context) {
      const run = currentRun(api.conversationId);
      const choice = required(store.findSource(run.id, publicSourceUrl(url) ?? ''), '请先通过公开搜索获得此链接。');
      const findings = config.demo ? {
        text: '演示正文。WAL 文件保存尚未写回数据库主文件的更改。',
        sources: [{ ...choice, accessedAt: Date.now() }],
      } : await searchWithModel(config, `Open and read this exact public page. Summarize its contents and cite the page: ${choice.url}`, context.abortSignal);
      const matched = findings.sources.find((item) => item.url === choice.url);
      if (!matched || !findings.text) return { ...result(`模型未能读取公开来源 ${choice.title}`), isError: true };
      store.storeSources(run.id, [matched]);
      return result(JSON.stringify({ ...matched, content: findings.text }));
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
