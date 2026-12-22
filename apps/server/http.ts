import { registerFollowUpRoutes } from './automations/routes.ts';
import { listAutomations } from './automations/views.ts';
import { dispatchPush, endpoint, keys, subscription, unsubscribe } from './push.ts';
import { preview, absoluteTime } from './schedules.ts';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastify from 'fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { ConversationView, ConversationWatch } from '@earendil-works/pi-durable';
import {
  automationHistory, accessRequest, executionModeUpdate, fileExtension, id, imageExtensions, isTerminal, MAX_FILES, permissions, preferences, prompt, run, scheduleInput, threadUpdate, title, uploadFile,
} from '../../packages/contracts/index.ts';
import type { Config } from './config.ts';
import { acquireDataLock } from './storage/data-lock.ts';
import { HttpError, required } from './errors.ts';
import { AgentRuntime } from './agent/runtime.ts';
import { Store } from './storage/store.ts';
import { parseFiles, uploadFileDigests } from './attachments/attachments.ts';
import { registerModelRoutes } from './models/routes.ts';
import { registerConnectorRoutes } from './connectors/routes.ts';
import { ConnectorManager } from './connectors/manager.ts';
import { feishuCallbackPath } from './connectors/auth/feishu-oauth.ts';
import { googleCallbackPath } from './connectors/auth/google-oauth.ts';
import { mailDecision, mailDraft, mailEdit } from '../../packages/contracts/mail.ts';
import { recoverWorkspace } from './storage/data-files.ts';
import { registerDataRoutes } from './storage/data-routes.ts';
import { memorySettingsUpdate, topicSlug, uncertainBatchResolution, workspaceFileName, workspaceFileUpdate } from '../../packages/contracts/workspace.ts';
import { contentHash, MemoryMutationService, readMemoryFileState, readWorkspaceFile, replaceWorkspaceFile, topicFilePath, workspaceDirectory } from './agent/workspace-memory.ts';
import { modelUpdate } from '../../packages/contracts/model.ts';
import { figmaCallbackPath } from './connectors/auth/figma-oauth.ts';
import { githubCallbackPath } from './connectors/auth/github-oauth.ts';
import { githubInstalledPath, githubRegistrationPath } from './connectors/auth/github-registration.ts';
import { slackCallbackPath } from './connectors/auth/slack-oauth.ts';
import { registerWatchRoutes } from './watches/routes.ts';
import { createConnectorWatchSourceReader } from './watches/sources.ts';
import { WatchWorker } from './watches/worker.ts';

const clientDirectory = fileURLToPath(new URL('../../dist/web', import.meta.url));
const routeId = z.object({ id });
const manualInput = z.object({ prompt, timezone: scheduleInput.shape.timezone.optional(), key: id, files: uploadFile.array().max(MAX_FILES).default([]) });
const keyed = z.object({ key: id });
const historyQuery = z.object({ before: z.coerce.number().int().positive().optional() });
const automationParams = z.object({ kind: z.enum(['schedule', 'watch', 'follow_up']), id });
const watchHistoryQuery = z.object({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();
const scheduleParams = z.object({ scheduleId: id });
const empty = { ok: true };

export async function createServer(config: Config, options: { logger?: boolean; onFatal?: (server: FastifyInstance) => void; parseFiles?: typeof parseFiles } = {}) {
  const parseUploadFiles = options.parseFiles ?? parseFiles;
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const release = acquireDataLock(config.dataDir);
  const server = fastify({ logger: options.logger ?? false, bodyLimit: 128_000, requestTimeout: 30_000 });
  let store: Store;
  let runtime: AgentRuntime;
  let connectors: ConnectorManager;
  let watchWorker: WatchWorker;
  let cleanupPending = false;
  function reportResetCleanup(error: unknown) {
    cleanupPending = true;
    server.log.warn({ err: error, directory: config.dataDir }, 'Could not remove staged Halo reset files');
  }
  async function openWorkspace() {
    const nextStore = new Store(join(config.dataDir, 'app.sqlite'), config.sandbox?.mode);
    let nextConnectors: ConnectorManager | undefined;
    try {
      nextConnectors = new ConnectorManager(nextStore, config.dataDir, {
        github: config.github,
        google: config.google,
        figma: config.figma,
        slack: config.slack,
        feishu: config.feishu,
        origin: config.origin ?? `http://${config.host}:${config.port}`,
        mailEnabled: !!config.google && !config.demo,
      });
      const nextRuntime = await AgentRuntime.open(nextStore, config, {
        report(error, runId) {
          server.log.warn({ runId, errorType: error instanceof Error ? error.name : 'runtime_report' }, 'Agent runtime event');
        },
        completion(event) { server.log.info(event, 'Agent task finished'); },
      }, nextConnectors);
      const connectorsForWorker = nextConnectors;
      const nextWatchWorker = new WatchWorker({
        demo: config.demo,
        store: nextStore,
        reader: createConnectorWatchSourceReader((serviceId, expected, action) =>
          connectorsForWorker.withWatchAccessToken(serviceId, expected, action)),
        connectorSnapshot: (serviceId) => connectorsForWorker.watchConnectorSnapshot(serviceId, config.demo),
        onAuthFailure: (serviceId, serviceRevision, message) =>
          connectorsForWorker.markWatchAuthFailure(serviceId, serviceRevision, message),
        onReport: (error, watchId) => {
          server.log.warn({ watchId, errorType: error instanceof Error ? error.name : 'watch_error' }, 'Watch worker event');
        },
      });
      return { store: nextStore, runtime: nextRuntime, connectors: nextConnectors, watchWorker: nextWatchWorker };
    } catch (error) {
      await nextConnectors?.close();
      nextStore.close();
      throw error;
    }
  }
  try {
    await recoverWorkspace(config.dataDir, { onCleanupError: reportResetCleanup });
    ({ store, runtime, connectors, watchWorker } = await openWorkspace());
  } catch (error) {
    release();
    throw error;
  }

  const streams = new Set<() => void>();
  const mutations = new Set<string>();
  let maintenance = false;
  let resetting = false;
  let workspaceOpen = true;
  async function closeWorkspace(opened: { runtime: AgentRuntime; connectors: ConnectorManager; store: Store; watchWorker: WatchWorker }) {
    try { await opened.watchWorker.close(); }
    finally {
      try { await opened.runtime.close(); }
      finally {
        try { await opened.connectors.close(); }
        finally { opened.store.close(); }
      }
    }
  }
  server.addHook('preClose', async () => { for (const stop of streams) stop(); });
  const pushTimer = setInterval(() => {
    if (workspaceOpen) {
      try { dispatchPush(store); } catch { server.log.warn('Push delivery failed'); }
    }
  }, 5000);
  server.addHook('onClose', async () => {
    clearInterval(pushTimer);
    try { if (workspaceOpen) await closeWorkspace({ runtime, connectors, store, watchWorker }); }
    finally { release(); }
  });

  server.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      const tooLarge = issue?.code === 'custom' && issue.params?.workspaceTooLarge;
      void reply.code(tooLarge ? 413 : 400).send({ error: issue?.message ?? '输入无效。' });
      return;
    }
    if (error instanceof HttpError) {
      void reply.code(error.statusCode).send({ error: error.message });
      return;
    }
    if (typeof error === 'object' && error !== null && 'statusCode' in error
      && typeof error.statusCode === 'number' && error.statusCode < 500) {
      void reply.code(error.statusCode).send({ error: '请求格式无效。' });
      return;
    }
    request.log.error({ errorType: error instanceof Error ? error.name : 'unknown' }, 'Request failed');
    void reply.code(500).send({ error: '服务暂时无法完成请求。' });
  });

  function verifyRequestOrigin(request: FastifyRequest) {
    const expectedOrigin = config.origin ?? `${request.protocol}://${request.host}`;
    const origin = request.headers.origin;
    if (request.headers['x-halo-request'] !== '1' || (origin !== undefined && origin !== expectedOrigin)) {
      throw new HttpError(403, '请求来源无效。');
    }
  }

  server.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'self'; object-src 'none'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com");
    const path = request.url.split('?')[0];
    if (!path?.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (maintenance) throw new HttpError(503, '正在导出或重置工作台，请稍后重试。');
    if ([githubCallbackPath, githubRegistrationPath, githubInstalledPath, googleCallbackPath, figmaCallbackPath, slackCallbackPath, feishuCallbackPath].includes(path)) mutations.add(request.id);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      verifyRequestOrigin(request);
      if (path !== '/api/data/reset') mutations.add(request.id);
    }
  });
  server.addHook('onSend', async (request, reply, payload) => {
    if (mutations.has(request.id)) {
      if (reply.raw.destroyed || reply.raw.closed) mutations.delete(request.id);
      else reply.raw.once('close', () => { mutations.delete(request.id); });
    }
    return payload;
  });
  server.addHook('onResponse', async (request) => { mutations.delete(request.id); });
  server.addHook('onRequestAbort', async (request) => { mutations.delete(request.id); });

  let healthy = true;
  function watchRuntime(current: AgentRuntime) {
    void current.closed.then((end) => {
      if (end.kind !== 'failed') return;
      healthy = false;
      server.log.error('Agent storage closed after a failure');
      options.onFatal?.(server);
    });
  }
  watchRuntime(runtime);
  async function beginMaintenance() {
    if (maintenance || mutations.size) throw new HttpError(409, '有数据操作正在处理，请稍后重试。');
    if (runtime.modelService.sessions.pending) throw new HttpError(409, '请先完成或取消模型连接，再导出或重置工作台。');
    maintenance = true;
    await Promise.all([runtime.pauseAdmission(), watchWorker.pauseAndDrain()]);
    if (store.activeRuns().length) {
      maintenance = false;
      runtime.resumeAdmission();
      watchWorker.resume();
      throw new HttpError(409, '请先等待或停止所有活跃任务，再导出或重置工作台。');
    }
  }
  function endMaintenance() {
    if (!healthy) return;
    maintenance = false;
    runtime.resumeAdmission();
    watchWorker.resume();
  }
  server.get('/health', async (_request, reply) => healthy && !resetting ? empty : reply.code(503).send({ ok: false }));
  server.get('/api/config', async () => ({ demo: config.demo }));
  registerModelRoutes(server, () => runtime.modelService);
  server.get('/api/model', async () => runtime.modelService.info());
  server.put('/api/model', async (request) => {
    const input = modelUpdate.parse(request.body);
    const model = runtime.modelService.info();
    if (input.id !== model.id || input.providerId !== model.providerId) throw new HttpError(409, '模型配置已更改，请刷新后重试。');
    if (!model.levels.includes(input.reasoning)) throw new HttpError(400, '当前模型不支持此推理级别。');
    const selection = required(runtime.modelService.defaults().chat ?? undefined, '请先选择默认模型。');
    store.setModelReasoning({ id: runtime.modelService.reasoningKey(selection), reasoning: input.reasoning });
    return runtime.modelService.info(selection, input.reasoning);
  });

  function memoryService() {
    return new MemoryMutationService(workspaceDirectory(config.workspaceDir), store);
  }
  server.get('/api/workspace-files/:name', async (request) => {
    const { name } = z.object({ name: workspaceFileName }).parse(request.params);
    const content = readWorkspaceFile(workspaceDirectory(config.workspaceDir), name);
    return { name, content, version: contentHash(content) };
  });
  server.put('/api/workspace-files/:name', { bodyLimit: 200 * 1024 }, async (request) => {
    const { name } = z.object({ name: workspaceFileName }).parse(request.params);
    const input = workspaceFileUpdate.parse(request.body);
    if (name === 'MEMORY.md') {
      const saved = memoryService().replaceMemoryFileFromUi({ filePath: 'MEMORY.md', content: input.content, version: input.version });
      return { name, content: saved.content, version: saved.version };
    }
    replaceWorkspaceFile(workspaceDirectory(config.workspaceDir), name, input.content, input.version);
    return { name, content: input.content, version: contentHash(input.content) };
  });
  server.get('/api/memory/topics', async () => memoryService().listTopics());
  server.get('/api/memory/topics/:topic', async (request) => {
    const { topic } = z.object({ topic: topicSlug }).parse(request.params);
    const filePath = topicFilePath(topic);
    const state = readMemoryFileState(workspaceDirectory(config.workspaceDir), filePath);
    if (!state.exists) throw new HttpError(404, '找不到这个主题记忆文件。');
    return { topic, filePath, content: state.content, version: state.hash, bytes: Buffer.byteLength(state.content) };
  });
  server.put('/api/memory/topics/:topic', { bodyLimit: 200 * 1024 }, async (request) => {
    const { topic } = z.object({ topic: topicSlug }).parse(request.params);
    const input = workspaceFileUpdate.parse(request.body);
    const saved = memoryService().replaceMemoryFileFromUi({ filePath: topicFilePath(topic), content: input.content, version: input.version });
    return { topic, filePath: saved.filePath, content: saved.content, version: saved.version, bytes: saved.bytes };
  });
  server.delete('/api/memory/topics/:topic', async (request) => {
    const { topic } = z.object({ topic: topicSlug }).parse(request.params);
    const { version } = z.object({ version: workspaceFileUpdate.shape.version }).strict().parse(request.body);
    memoryService().replaceMemoryFileFromUi({ filePath: topicFilePath(topic), content: '', version, afterExists: false });
    return empty;
  });
  server.get('/api/memory/revisions', async () => {
    return store.memory.listRevisions(50);
  });
  server.post('/api/memory/revisions/:id/undo', async (request) => {
    const { id: revisionId } = routeId.parse(request.params);
    return memoryService().revertRevision(revisionId);
  });
  server.get('/api/memory/settings', async () => runtime.getMemorySettings());
  server.put('/api/memory/settings', async (request) => {
    const { autoDistillEnabled } = memorySettingsUpdate.parse(request.body);
    return runtime.setAutoDistillEnabled(autoDistillEnabled);
  });
  server.post('/api/memory/threads/:id/accelerate', async (request) => {
    const { id: threadId } = routeId.parse(request.params);
    required(store.getThread(threadId));
    runtime.accelerateMemoryThread(threadId);
    return empty;
  });
  server.get('/api/memory/distill/jobs', async () => runtime.listDistillJobs());
  server.post('/api/memory/distill/jobs/:id/skip', async (request) => {
    const { id } = routeId.parse(request.params);
    if (!store.memory.skipParkedDistillJob(id)) throw new HttpError(409, '任务状态已改变或有未处理的记忆写入。');
    return { id };
  });
  server.post('/api/memory/distill/jobs/:id/retry', async (request) => {
    const { id: jobId } = routeId.parse(request.params);
    try { return runtime.retryParkedDistillJob(jobId); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, error instanceof Error ? error.message : '无法重试该提炼任务。');
    }
  });
  server.post('/api/memory/consolidate', async () => runtime.consolidateMemory(true));
  server.get('/api/memory/uncertain', async () => memoryService().listUncertainBatches());
  server.post('/api/memory/uncertain/:id/resolve', async (request) => {
    const { id: batchId } = routeId.parse(request.params);
    const { decision, expectedFiles } = uncertainBatchResolution.parse(request.body);
    return memoryService().resolveUncertainBatch(batchId, decision, expectedFiles);
  });
  server.post('/api/memory/entries/:id/pin', async (request) => {
    const { id: entryId } = z.object({ id: z.string().min(1).max(120) }).parse(request.params);
    const { pinned } = z.object({ pinned: z.boolean() }).strict().parse(request.body);
    if (!store.memory.setEntryPinned(entryId, pinned)) throw new HttpError(404, '找不到这条记忆元数据。');
    return empty;
  });

  server.get('/api/threads', async () => store.listThreads());
  server.get('/api/threads/main', async () => store.getMainThread());
  server.post('/api/threads', async (request, reply) => {
    const input = z.object({ title }).parse(request.body);
    return reply.code(201).send(store.createThread(input.title));
  });
  server.patch('/api/threads/:id', async (request) => {
    return store.updateThread(routeId.parse(request.params).id, threadUpdate.parse(request.body));
  });
  server.delete('/api/threads/:id', async (request) => {
    await runtime.deleteThread(routeId.parse(request.params).id);
    return empty;
  });
  server.post('/api/threads/:id/runs', { bodyLimit: 28 * 1024 * 1024 }, async (request, reply) => {
    const { id: threadId } = routeId.parse(request.params);
    required(store.getThread(threadId));
    if (store.isSubagentThread(threadId)) throw new HttpError(409, '子代理使用任务快照，请在原会话中发送消息。');
    const input = manualInput.parse(request.body);
    const existing = store.findIdempotentRun({
      threadId,
      prompt: input.prompt,
      requestKey: input.key,
      trigger: 'manual',
      fileDigests: () => uploadFileDigests(input.files),
    });
    if (existing) {
      runtime.notifyRun(existing.run.id);
      void runtime.tick();
      return reply.code(202).send({ ...run.parse(existing.run), message: runtime.inputMessage(existing.input) });
    }
    const active = store.activeRuns().find((run) => run.threadId === threadId);
    const selection = active ? runtime.modelService.selectionForRun(active).chat : runtime.modelService.defaults().chat;
    if (!selection) throw new HttpError(409, '请先在设置的“模型与提供商”中连接服务并选择默认模型。');
    const selectedModel = runtime.modelService.model(selection);
    if (!selectedModel.input.includes('image') && input.files.some((file) => imageExtensions.includes(fileExtension(file.name)))) {
      throw new HttpError(415, '当前模型不支持图片，请配置支持图片的模型后重试。');
    }
    const files = await parseUploadFiles(input.files);
    const afterEntry = await runtime.lastEntry(threadId);
    const item = store.createRun({ threadId, prompt: input.prompt, timezone: input.timezone, requestKey: input.key, trigger: 'manual', files, afterEntry });
    runtime.notifyRun(item.id);
    void runtime.tick();
    return reply.code(202).send({ ...run.parse(item), message: runtime.inputMessage(required(store.getInput(input.key))) });
  });
  server.get('/api/threads/:id/subagents', async (request) => {
    const { id } = routeId.parse(request.params);
    required(store.getThread(id));
    return store.subagentsForThread(id).map((child) => store.subagentSummary(child));
  });
  server.get('/api/threads/:id/messages', async (request) => {
    const { id: threadId } = routeId.parse(request.params);
    required(store.getThread(threadId));
    const { before } = historyQuery.parse(request.query);
    return runtime.history(threadId, before);
  });
  server.get('/api/runs', async () => store.listRuns().map((item) => run.parse(item)));
  server.get('/api/attachments/:id', async (request, reply) => {
    const file = required(store.getFile(routeId.parse(request.params).id));
    const { inline } = z.object({ inline: z.literal('1').optional() }).parse(request.query);
    const display = inline && file.mediaType.startsWith('image/') ? 'inline' : 'attachment';
    const filename = encodeURIComponent(file.name).replaceAll(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
    return reply.type(file.mediaType).header('content-disposition', `${display}; filename="halo-file"; filename*=UTF-8''${filename}`).send(file.data);
  });
  server.get('/api/runs/:id', async (request) => {
    const { id: runId } = routeId.parse(request.params);
    const { before } = historyQuery.parse(request.query);
    return runtime.view(required(store.getRun(runId)), { before });
  });
  server.post('/api/runs/:id/cancel', async (request, reply) => {
    const { id: runId } = routeId.parse(request.params);
    const current = store.requestCancel(runId);
    runtime.notifyRun(runId);
    void runtime.tick();
    return reply.code(202).send(run.parse(current));
  });
  server.post('/api/runs/:id/retry', async (request, reply) => {
    const { id: previousId } = routeId.parse(request.params);
    const previous = required(store.getRun(previousId));
    if (previous.status !== 'failed' && previous.status !== 'cancelled') throw new HttpError(409, '此任务当前无法重试。');
    const { key } = keyed.parse(request.body);
    const item = store.retryRun(previousId, key, await runtime.lastEntry(previous.threadId));
    runtime.notifyRun(item.id);
    void runtime.tick();
    return reply.code(202).send(run.parse(item));
  });
  server.get('/api/runs/:id/events', async (request, reply) => {
    const { id: runId } = routeId.parse(request.params);
    const item = required(store.getRun(runId));
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    });
    response.flushHeaders();
    const controller = new AbortController();
    let watch: ConversationWatch | undefined;
    let live: ConversationView | undefined;
    let previous = '';
    let sending = false;
    let dirty = false;
    let closed = false;
    function stop(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      controller.abort();
      clearInterval(refreshTimer);
      clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    }
    async function send(): Promise<void> {
      if (closed) return;
      if (sending) {
        dirty = true;
        return;
      }
      sending = true;
      dirty = false;
      try {
        const current = required(store.getRun(runId));
        if (!watch && !isTerminal(current.status)) {
          watch = await runtime.observe(item.threadId, controller.signal);
          if (watch) {
            live = watch.value;
            watch.start(async (call) => {
              if (call.kind === 'value') { live = call.value; void send(); }
            });
          }
        }
        const view = await runtime.view(current, { live });
        if (closed) return;
        const payload = JSON.stringify(view);
        if (payload !== previous) {
          previous = payload;
          if (response.writableLength > 256_000) { stop(); return; }
          response.write(`event: snapshot\ndata: ${payload}\n\n`);
        }
        if (isTerminal(view.run.status)) stop();
      } catch (error) {
        if (!closed) request.log.warn({ runId, errorType: error instanceof Error ? error.name : 'unknown' }, 'SSE stream ended');
        stop();
      } finally {
        sending = false;
        if (dirty && !closed) {
          dirty = false;
          void send();
        }
      }
    }
    const unsubscribe = runtime.subscribeRun(runId, () => { void send(); });
    const refreshTimer = setInterval(() => { void send(); }, 2_500);
    const heartbeat = setInterval(() => { if (!closed) response.write(': ping\n\n'); }, 15_000);
    streams.add(stop);
    response.on('close', stop);
    void send();
  });

  function inboxPage(cursor?: string) {
    let snapshots: ReturnType<ConnectorManager['watchConnectorSnapshots']> | undefined;
    return store.inboxPage(service => {
      snapshots ??= connectors.watchConnectorSnapshots(config.demo);
      return required(snapshots.get(service));
    }, cursor);
  }
  server.get('/api/inbox', async () => inboxPage().items);
  server.get('/api/inbox/unread', async () => ({ unread: store.unreadCount() }));
  server.get('/api/inbox/page', async request => {
    const { cursor } = z.strictObject({ cursor: z.string().min(1).max(64).optional() }).parse(request.query);
    return inboxPage(cursor);
  });
  server.patch('/api/inbox/:id', async (request) => {
    store.markRead(routeId.parse(request.params).id);
    return empty;
  });
  function verifyMailReviewer(origin: string | undefined, cookies: string | undefined) {
    if (!connectors.googleOAuth || origin !== new URL(connectors.googleOAuth.config.callbackUrl).origin || !connectors.canReviewMail(cookies)) {
      throw new HttpError(403, '请在当前浏览器连接 Gmail 发信后审批。');
    }
  }
  server.get('/api/mail-drafts', async (request) => ({ reviewEnabled: connectors.canReviewMail(request.headers.cookie), drafts: store.mail.list() }));
  server.patch('/api/mail-drafts/:id', async (request) => {
    const input = mailEdit.parse(request.body);
    verifyMailReviewer(request.headers.origin, request.headers.cookie);
    return mailDraft.parse(store.mail.edit(routeId.parse(request.params).id, input.version, input.content, connectors.mailSender()));
  });
  server.post('/api/mail-drafts/:id/decision', async (request) => {
    const input = mailDecision.parse(request.body);
    verifyMailReviewer(request.headers.origin, request.headers.cookie);
    const { id } = routeId.parse(request.params);
    const draft = required(store.mail.get(id));
    if (draft.version !== input.version) throw new HttpError(409, '邮件草稿已更改，请重新审阅。');
    let grant: string | null = null;
    if (draft.state === 'pending' && input.decision === 'approve') {
      const sender = connectors.mailSender();
      if (!sender.grant) throw new HttpError(409, '请先在设置中连接 Gmail 发信。');
      if (draft.account !== sender.account || (draft.grant !== null && draft.grant !== sender.grant) || draft.from !== sender.from) {
        throw new HttpError(409, '发信授权已更改，请编辑并保存为新版本后再审批。');
      }
      grant = sender.grant;
    }
    const result = store.mail.decide(id, input.version, input.decision, grant);
    void runtime.tick();
    return mailDraft.parse(result);
  });
  server.get('/api/push', async () => ({ key: keys(store).publicKey }));
  server.post('/api/push', async request => {
    const sub = subscription.parse(request.body);
    store.plans.subscribe(sub);
    return empty;
  });
  server.delete('/api/push', async request => {
    unsubscribe(store, z.object({ endpoint }).parse(request.body).endpoint);
    return empty;
  });
  server.post('/api/inbox/:id/snooze', async request => store.plans.snooze(routeId.parse(request.params).id,
    z.object({ minutes: z.number().int() }).parse(request.body).minutes));
  server.get('/api/automations', async () => {
    const snapshots = connectors.watchConnectorSnapshots(config.demo);
    return listAutomations(store.listSchedules(), store.watches.listViews(snapshots),
      store.followUps.list(service => required(snapshots.get(service))));
  });
  server.get('/api/automations/:kind/:id/history', async request => {
    const { kind, id } = automationParams.parse(request.params);
    if (kind === 'follow_up') {
      const { cursor } = z.strictObject({ cursor: z.coerce.number().int().positive().optional() }).parse(request.query);
      return automationHistory.parse({ kind, ...store.followUps.history(id, cursor) });
    }
    if (kind === 'watch') {
      const page = store.watches.listEvents(id, watchHistoryQuery.parse(request.query));
      return automationHistory.parse({ kind, ...page });
    }
    z.object({}).strict().parse(request.query);
    return automationHistory.parse({ kind, items: store.plans.historyWithRunStatus(id), nextCursor: null });
  });
  server.get('/api/schedules', async () => store.listSchedules());
  server.get('/api/schedules/:id', async request => required(store.getSchedule(routeId.parse(request.params).id)));
  server.get('/api/schedules/:id/occurrences', async request => store.plans.history(routeId.parse(request.params).id));
  const versioned = z.object({ expectedVersion: z.number().int() });
  const planRequest = scheduleInput.extend({
    period: z.union([scheduleInput.shape.period, z.object({kind: z.literal('local'), date: z.iso.date()})]),
    through: z.iso.date().optional(),
  });
  function planInput(body: unknown) {
    const data = planRequest.parse(body);
    if (data.period.kind === 'local') {
      data.period = { kind: 'once', at: absoluteTime(data.period.date, data.time, data.timezone) };
    }
    if (data.through) data.endAt = absoluteTime(data.through, '23:59:59.999', data.timezone);
    return scheduleInput.parse(data);
  }
  server.post('/api/schedules/preview', async request => preview(planInput(request.body), Date.now()));
  server.post('/api/schedules', async (request, reply) => reply.code(201).send(store.plans.create(planInput(request.body),
    { key: z.object({ key: id.optional() }).parse(request.body).key })));
  server.patch('/api/schedules/:id', async request => {
    const value = routeId.parse(request.params).id;
    const original = required(store.getSchedule(value));
    const updates = planRequest.partial().parse(request.body);
    // Older editors also sent enabled=true when saving a pending draft.
    const enable = updates.enabled === true && Object.keys(updates).length === 1;
    return store.plans.change(value, versioned.parse(request.body).expectedVersion,
      planInput({ ...original, ...updates }), enable ? 'enable' : 'edit');
  });
  server.post('/api/schedules/:id/cancel', async request =>
    store.plans.change(routeId.parse(request.params).id, versioned.parse(request.body).expectedVersion, {}, 'cancel'));
  server.delete('/api/schedules/:id', async request => {
    const value = routeId.parse(request.params).id;
    const item = required(store.getSchedule(value));
    if (item.status !== 'completed' && item.status !== 'cancelled') throw new HttpError(409, '请先取消计划。');
    store.deleteSchedule(value);
    return empty;
  });
  server.post('/api/schedules/:scheduleId/runs', async (request, reply) => {
    const { scheduleId } = scheduleParams.parse(request.params);
    const scheduled = required(store.getSchedule(scheduleId));
    if (scheduled.kind !== 'agent') throw new HttpError(400, '提醒无需试跑。');
    const { key } = keyed.parse(request.body);
    const item = store.createRun({ prompt: scheduled.prompt, timezone: scheduled.timezone, requestKey: key, trigger: 'trial', scheduleId });
    runtime.notifyRun(item.id);
    void runtime.tick();
    return reply.code(202).send(run.parse(item));
  });

  server.get('/api/artifacts/:id', async (request, reply) => {
    const item = required(store.getArtifact(routeId.parse(request.params).id));
    const name = item.title.replaceAll(/[\r\n/\\]/g, '-');
    const filename = encodeURIComponent(name).replaceAll(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16)}`);
    const references = item.sources.map((source) => `- ${source.title.replaceAll(/[\r\n]/g, ' ')} — <${source.url}>\n`).join('');
    return reply.type('text/markdown; charset=utf-8')
      .header('content-disposition', `attachment; filename="halo-report.md"; filename*=UTF-8''${filename}.md`)
      .send(references ? `${item.markdown}\n\n## 来源\n\n${references}` : item.markdown);
  });
  server.get('/api/preferences', async () => store.getPreferences());
  server.put('/api/preferences', async (request) => store.setPreferences(preferences.parse(request.body)));
  registerConnectorRoutes(server, () => ({ connectors, runtime }));
  registerFollowUpRoutes(server, () => ({ store, connectors, watchWorker, demo: config.demo }));
  registerWatchRoutes(server, () => ({ store, connectors, watchWorker, demo: config.demo }));
  server.get('/api/execution-security', async () => runtime.executionSecurity);
  server.put('/api/execution-security', async (request) => runtime.setExecutionMode(executionModeUpdate.parse(request.body).mode));
  server.get('/api/permissions', async () => store.getPermissions());
  server.put('/api/permissions', async (request) => {
    const updates = permissions.parse(request.body);
    const known = store.getPermissions();
    for (const key of Object.keys(updates)) {
      if (!Object.hasOwn(known, key)) throw new HttpError(400, '包含不支持的权限项。');
    }
    const result = store.setPermissions(updates);
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
  });
  server.get('/api/access-requests', async () => store.listAccessRequests());
  server.post('/api/access-requests/:id/decision', async (request) => {
    const { decision } = z.object({ decision: z.enum(['approved', 'rejected']) }).strict().parse(request.body);
    const result = store.decideAccessRequest(routeId.parse(request.params).id, decision);
    runtime.notifyRun(result.runId);
    void runtime.tick();
    return accessRequest.parse(result);
  });
  registerDataRoutes(server, {
    dataDir: config.dataDir,
    current: () => ({ store, runtime, connectors, watchWorker }),
    verifyRequestOrigin,
    beginMaintenance,
    endMaintenance,
    setResetting: (value) => { resetting = value; },
    isCleanupPending: () => cleanupPending,
    clearCleanupPending: () => { cleanupPending = false; },
    reportResetCleanup,
    closeStreams: () => { for (const stop of streams) stop(); },
    openWorkspace,
    closeWorkspace,
    setWorkspaceOpen: (open) => { workspaceOpen = open; },
    assignWorkspace: (next) => {
      ({ store, runtime, connectors, watchWorker } = next);
      workspaceOpen = true;
    },
    watchRuntime,
    markFatal: () => {
      healthy = false;
      options.onFatal?.(server);
    },
  });

  if (existsSync(join(clientDirectory, 'index.html'))) {
    await server.register(fastifyStatic, {
      root: clientDirectory,
      wildcard: false,
      setHeaders(reply, path) {
        if (dirname(path) === join(clientDirectory, 'assets')) {
          reply.header('cache-control', 'public, max-age=31536000, immutable');
        } else if (['index.html', 'halo-sw.js'].includes(basename(path))) {
          reply.header('cache-control', 'no-cache');
        }
      },
    });
    for (const route of ['/', '/runs', '/inbox', '/schedules', '/settings']) {
      if (route === '/') continue;
      server.get(route, async (_request, reply) => reply.sendFile('index.html'));
    }
  }
  try {
    await runtime.start();
    watchWorker.start();
  } catch (error) {
    await server.close();
    throw error;
  }
  return server;
}
