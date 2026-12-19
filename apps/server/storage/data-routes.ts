import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_MEMORY_IMPORT_BYTES, memoryArchive, memoryImport } from '../../../packages/contracts/data.ts';
import type { AgentRuntime } from '../agent/runtime.ts';
import type { ConnectorManager } from '../connectors/manager.ts';
import { HttpError } from '../errors.ts';
import type { WatchWorker } from '../watches/worker.ts';
import { commitWorkspace, recoverWorkspace, stageWorkspace } from './data-files.ts';
import type { Store } from './store.ts';

const empty = { ok: true };
const resetCleanupFailed = '新工作台已启动，但旧数据清理失败，请检查数据目录中的 .reset- 文件夹。';

export type WorkspaceHandles = {
  store: Store;
  runtime: AgentRuntime;
  connectors: ConnectorManager;
  watchWorker: WatchWorker;
};

export type DataRouteContext = {
  dataDir: string;
  current: () => WorkspaceHandles;
  verifyRequestOrigin: (request: FastifyRequest) => void;
  beginMaintenance: () => Promise<void>;
  endMaintenance: () => void;
  setResetting: (value: boolean) => void;
  isCleanupPending: () => boolean;
  clearCleanupPending: () => void;
  reportResetCleanup: (error: unknown) => void;
  closeStreams: () => void;
  openWorkspace: () => Promise<WorkspaceHandles>;
  closeWorkspace: (opened: WorkspaceHandles) => Promise<void>;
  setWorkspaceOpen: (open: boolean) => void;
  assignWorkspace: (next: WorkspaceHandles) => void;
  watchRuntime: (runtime: AgentRuntime) => void;
  markFatal: () => void;
};

export function registerDataRoutes(server: FastifyInstance, context: DataRouteContext) {
  server.get('/api/data/summary', async () => context.current().store.dataSummary());
  server.get('/api/data/memory', async (_request, reply) => {
    const data = memoryArchive.safeParse(context.current().store.exportMemory());
    if (!data.success) throw new HttpError(413, '记忆超过单次导入上限，请使用业务数据导出。');
    const output = JSON.stringify(data.data, null, 2);
    if (Buffer.byteLength(output) > MAX_MEMORY_IMPORT_BYTES) throw new HttpError(413, '记忆超过 8 MB，请使用业务数据导出。');
    return reply.type('application/json').header('content-disposition', 'attachment; filename="halo-memory.json"').send(output);
  });
  server.post('/api/data/memory', { bodyLimit: MAX_MEMORY_IMPORT_BYTES + 1024 }, async (request) => {
    const input = memoryImport.parse(request.body);
    return context.current().store.importMemory(input.memory, input.key);
  });
  server.get('/api/data/export', async (request, reply) => {
    context.verifyRequestOrigin(request);
    await context.beginMaintenance();
    let released = false;
    function releaseExport() {
      if (released) return;
      released = true;
      context.endMaintenance();
    }
    try {
      async function* records() {
        try {
          const { store, runtime, connectors } = context.current();
          yield JSON.stringify({ kind: 'manifest', version: 1, exportedAt: new Date().toISOString(), format: 'halo-ndjson' }) + '\n';
          for (const record of store.exportRecords()) yield JSON.stringify(record) + '\n';
          for (const record of store.mail.exportRecords()) yield JSON.stringify(record) + '\n';
          yield JSON.stringify({ kind: 'connectors', value: connectors.listViews() }) + '\n';
          for (const item of store.listThreads(true)) {
            let before: number | undefined;
            do {
              const page = await runtime.history(item.id, before);
              for (const entry of page.items) yield JSON.stringify({ kind: 'history', threadId: item.id, value: entry }) + '\n';
              before = page.cursor === null ? undefined : Number(page.cursor);
            } while (before !== undefined);
          }
          yield JSON.stringify({ kind: 'end', completed: true }) + '\n';
        } finally { releaseExport(); }
      }
      const stream = Readable.from(records());
      stream.once('close', releaseExport);
      reply.raw.once('close', releaseExport);
      return reply.type('application/x-ndjson').header('content-disposition', 'attachment; filename="halo-data.ndjson"').send(stream);
    } catch (error) {
      releaseExport();
      throw error;
    }
  });
  server.post('/api/data/reset', async (request) => {
    z.object({ confirmation: z.literal('重置 Halo') }).strict().parse(request.body);
    await context.beginMaintenance();
    context.setResetting(true);
    function failReset(error: unknown): never {
      server.log.error({ err: error, directory: context.dataDir }, 'Halo reset recovery failed');
      context.markFatal();
      throw new HttpError(503, '重置文件恢复失败，服务已停止接收数据操作，请检查数据目录中的 .reset- 文件夹。');
    }
    try {
      if (context.isCleanupPending()) {
        try { await recoverWorkspace(context.dataDir); context.clearCleanupPending(); }
        catch (error) {
          context.reportResetCleanup(error);
          throw new HttpError(500, resetCleanupFailed);
        }
      }
      context.closeStreams();
      context.setWorkspaceOpen(false);
      const previous = context.current();
      try { await context.closeWorkspace(previous); }
      catch (error) { failReset(error); }
      let replacement: WorkspaceHandles | undefined;
      try {
        const staged = await stageWorkspace(context.dataDir);
        replacement = await context.openWorkspace();
        await replacement.runtime.pauseAdmission();
        await replacement.watchWorker.pauseAndDrain();
        await replacement.runtime.start();
        replacement.watchWorker.start();
        await commitWorkspace(context.dataDir, staged);
      } catch (error) {
        let recovery: Awaited<ReturnType<typeof recoverWorkspace>>;
        try {
          if (replacement) await context.closeWorkspace(replacement);
          recovery = await recoverWorkspace(context.dataDir, { requireWorkspace: true, onCleanupError: context.reportResetCleanup });
          const recovered = await context.openWorkspace();
          context.assignWorkspace(recovered);
          await recovered.runtime.pauseAdmission();
          await recovered.watchWorker.pauseAndDrain();
          await recovered.runtime.start();
          recovered.watchWorker.start();
          context.watchRuntime(recovered.runtime);
        } catch (cause) { failReset(cause); }
        if (recovery === 'committed') {
          if (context.isCleanupPending()) throw new HttpError(500, resetCleanupFailed);
          return empty;
        }
        server.log.error({ errorType: error instanceof Error ? error.name : 'unknown' }, 'Workspace reset rolled back');
        throw new HttpError(500, '重置失败，原工作台已恢复。');
      }
      context.assignWorkspace(replacement);
      context.watchRuntime(replacement.runtime);
      try { await recoverWorkspace(context.dataDir); }
      catch (error) {
        context.reportResetCleanup(error);
        throw new HttpError(500, resetCleanupFailed);
      }
      return empty;
    } finally { context.setResetting(false); context.endMaintenance(); }
  });
}
