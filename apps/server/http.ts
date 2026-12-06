import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { ConversationView, ConversationWatch } from '@earendil-works/pi-durable';
import {
  accessRequest, approval, id, isTerminal, MAX_FILES, permissions, preferences, prompt, run, scheduleInput, threadUpdate, title, uploadFile,
} from '../../packages/contracts/index.ts';
import type { Config } from './config.ts';
import { acquireDataLock } from './storage/data-lock.ts';
import { HttpError, required } from './errors.ts';
import { AgentRuntime } from './agent/runtime.ts';
import { Store } from './storage/store.ts';
import { parseFiles } from './attachments/attachments.ts';
import { currentModelInfo, modelProvider } from './models/provider.ts';
import { GitHubConnector } from './connectors/github/github.ts';
import { GoogleConnector, googleOAuthNotConfigured } from './connectors/google/google.ts';
import { googleCallbackPath } from './connectors/google/google-oauth.ts';
import { googleOAuthState, googleService } from '../../packages/contracts/google.ts';
import { MAX_MEMORY_IMPORT_BYTES, memoryArchive, memoryImport } from '../../packages/contracts/data.ts';
import { restoreWorkspace, stageWorkspace, WorkspaceRecoveryError } from './storage/data-files.ts';
import { workspaceFileName, workspaceFileUpdate } from '../../packages/contracts/workspace.ts';
import { contentHash, memoryEntries, readWorkspaceFile, replaceWorkspaceFile, workspaceDirectory } from './agent/workspace-memory.ts';
import { modelUpdate } from '../../packages/contracts/model.ts';
import { githubCallbackPath } from './connectors/github/github-oauth.ts';
import { githubInstalledPath, githubRegistrationPath } from './connectors/github/github-registration.ts';

const clientDirectory = fileURLToPath(new URL('../../dist/web', import.meta.url));
const routeId = z.object({ id });
const manualInput = z.object({ prompt, key: id, files: uploadFile.array().max(MAX_FILES).default([]) });
const keyed = z.object({ key: id });
const scheduleParams = z.object({ scheduleId: id });
const empty = { ok: true };

export async function createServer(config: Config, options: { logger?: boolean; onFatal?: (server: FastifyInstance) => void } = {}) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const release = acquireDataLock(config.dataDir);
  const server = fastify({ logger: options.logger ?? false, bodyLimit: 128_000, requestTimeout: 30_000 });
  let store: Store;
  let runtime: AgentRuntime;
  let github: GitHubConnector;
  let google: GoogleConnector;
  async function openWorkspace() {
    const nextStore = new Store(join(config.dataDir, 'app.sqlite'));
    try {
      const nextGitHub = new GitHubConnector(nextStore, config.dataDir, config.github, config.origin ?? `http://${config.host}:${config.port}`);
      const nextGoogle = new GoogleConnector(nextStore, config.dataDir, config.google);
      const nextRuntime = await AgentRuntime.open(nextStore, config, {
        report(error, runId) {
          server.log.warn({ runId, errorType: error instanceof Error ? error.name : 'runtime_report' }, 'Agent runtime event');
        },
        completion(event) { server.log.info(event, 'Agent task finished'); },
      }, nextGitHub, nextGoogle);
      return { store: nextStore, runtime: nextRuntime, github: nextGitHub, google: nextGoogle };
    } catch (error) {
      nextStore.close();
      throw error;
    }
  }
  try {
    ({ store, runtime, github, google } = await openWorkspace());
  } catch (error) {
    release();
    throw error;
  }

  const streams = new Set<() => void>();
  const mutations = new Set<string>();
  let maintenance = false;
  const acceptsImages = config.demo || modelProvider(config).getModels().some((model) => model.input.includes('image'));
  server.addHook('preClose', async () => { for (const stop of streams) stop(); });
  server.addHook('onClose', async () => {
    try { await runtime.close(); }
    finally { try { store.close(); } finally { release(); } }
  });

  server.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) {
      void reply.code(400).send({ error: error.issues[0]?.message ?? '输入无效。' });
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

  server.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'self'; object-src 'none'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com");
    const path = request.url.split('?')[0];
    if (!path?.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (maintenance) throw new HttpError(503, '正在导出或重置工作台，请稍后重试。');
    if ([githubCallbackPath, githubRegistrationPath, githubInstalledPath, googleCallbackPath].includes(path)) mutations.add(request.id);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const expectedOrigin = config.origin ?? `${request.protocol}://${request.host}`;
      const origin = request.headers.origin;
      if (request.headers['x-halo-request'] !== '1' || (origin !== undefined && origin !== expectedOrigin)) {
        throw new HttpError(403, '请求来源无效。');
      }
      if (path !== '/api/data/reset') mutations.add(request.id);
    }
  });
  server.addHook('onResponse', async (request) => { mutations.delete(request.id); });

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
    maintenance = true;
    await runtime.pauseAdmission();
    if (store.activeRuns().length) {
      maintenance = false;
      runtime.resumeAdmission();
      throw new HttpError(409, '请先等待或停止所有活跃任务，再导出或重置工作台。');
    }
  }
  function endMaintenance() {
    if (!healthy) return;
    maintenance = false;
    runtime.resumeAdmission();
  }
  server.get('/health', async (_request, reply) => healthy ? empty : reply.code(503).send({ ok: false }));
  server.get('/api/config', async () => ({ demo: config.demo }));
  server.get('/api/model', async () => currentModelInfo(config, store.getModelReasoning(config.model)));
  server.put('/api/model', async (request) => {
    const input = modelUpdate.parse(request.body);
    const model = currentModelInfo(config);
    if (input.id !== model.id) throw new HttpError(409, '模型配置已更改，请刷新后重试。');
    if (!model.levels.includes(input.reasoning)) throw new HttpError(400, '当前模型不支持此推理级别。');
    store.setModelReasoning(input);
    return currentModelInfo(config, input.reasoning);
  });

  server.get('/api/workspace-files/:name', async (request) => {
    const { name } = z.object({ name: workspaceFileName }).parse(request.params);
    const content = readWorkspaceFile(workspaceDirectory(), name);
    return { name, content, version: contentHash(content) };
  });
  server.put('/api/workspace-files/:name', { bodyLimit: 200 * 1024 }, async (request) => {
    const { name } = z.object({ name: workspaceFileName }).parse(request.params);
    const input = workspaceFileUpdate.parse(request.body);
    if (name === 'MEMORY.md') {
      try { memoryEntries(input.content); }
      catch { throw new HttpError(400, '记忆条目标记无效或编号重复，请保留完整的条目注释。'); }
    }
    replaceWorkspaceFile(workspaceDirectory(), name, input.content, input.version);
    return { name, content: input.content, version: contentHash(input.content) };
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
    if (store.allSubagents().some((child) => child.childThreadId === threadId)) throw new HttpError(409, '子代理使用任务快照，请在原会话中发送消息。');
    const input = manualInput.parse(request.body);
    const files = await parseFiles(input.files);
    if (!acceptsImages && files.some((file) => file.mediaType.startsWith('image/'))) throw new HttpError(415, '当前模型不支持图片，请配置支持图片的模型后重试。');
    const afterEntry = await runtime.lastEntry(threadId);
    const item = store.createRun({ threadId, prompt: input.prompt, requestKey: input.key, trigger: 'manual', files, afterEntry });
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
    const { before } = z.object({ before: z.coerce.number().int().positive().optional() }).parse(request.query);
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
    return runtime.view(required(store.getRun(runId)));
  });
  server.post('/api/runs/:id/cancel', async (request, reply) => {
    const { id: runId } = routeId.parse(request.params);
    const current = store.requestCancel(runId);
    void runtime.tick();
    return reply.code(202).send(run.parse(current));
  });
  server.post('/api/runs/:id/retry', async (request, reply) => {
    const { id: previousId } = routeId.parse(request.params);
    const previous = required(store.getRun(previousId));
    if (previous.status !== 'failed' && previous.status !== 'cancelled') throw new HttpError(409, '此任务当前无法重试。');
    const { key } = keyed.parse(request.body);
    const item = store.retryRun(previousId, key, await runtime.lastEntry(previous.threadId));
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
    let closed = false;
    function stop(): void {
      if (closed) return;
      closed = true;
      controller.abort();
      clearInterval(refreshTimer);
      clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    }
    async function send(): Promise<void> {
      if (closed || sending) return;
      sending = true;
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
        const view = await runtime.view(current, live);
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
      }
    }
    const refreshTimer = setInterval(() => { void send(); }, 400);
    const heartbeat = setInterval(() => { if (!closed) response.write(': ping\n\n'); }, 15_000);
    streams.add(stop);
    response.on('close', stop);
    void send();
  });

  server.get('/api/inbox', async () => store.listInbox());
  server.patch('/api/inbox/:id', async (request) => {
    store.markRead(routeId.parse(request.params).id);
    return empty;
  });
  server.post('/api/approvals/:id/decision', async (request) => {
    const { decision } = z.object({ decision: z.enum(['approved', 'rejected']) }).parse(request.body);
    const item = store.decideApproval(routeId.parse(request.params).id, decision);
    void runtime.tick();
    return approval.parse(item);
  });
  server.get('/api/schedules', async () => store.listSchedules());
  server.post('/api/schedules', async (request, reply) => reply.code(201).send(store.writeSchedule(scheduleInput.parse(request.body))));
  server.patch('/api/schedules/:id', async (request) => {
    const value = routeId.parse(request.params).id;
    const original = required(store.getSchedule(value));
    const updates = scheduleInput.partial().parse(request.body);
    return store.writeSchedule(scheduleInput.parse({ ...original, ...updates }), value);
  });
  server.delete('/api/schedules/:id', async (request) => {
    store.deleteSchedule(routeId.parse(request.params).id);
    return empty;
  });
  server.post('/api/schedules/:scheduleId/runs', async (request, reply) => {
    const { scheduleId } = scheduleParams.parse(request.params);
    const scheduled = required(store.getSchedule(scheduleId));
    const { key } = keyed.parse(request.body);
    const item = store.createRun({ prompt: scheduled.prompt, requestKey: key, trigger: 'trial', scheduleId });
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
  server.get('/api/notes', async () => store.listNotes());
  server.post('/api/notes', async (request, reply) => {
    const input = z.object({ artifactId: id }).parse(request.body);
    return reply.code(201).send(store.saveNote(input.artifactId));
  });
  server.get('/api/preferences', async () => store.getPreferences());
  server.put('/api/preferences', async (request) => store.setPreferences(preferences.parse(request.body)));
  server.get('/api/connectors/github', async () => github.status());
  server.get('/api/connectors/github/oauth', async () => ({ configured: github.oauth !== undefined }));
  server.post('/api/connectors/github/oauth', async (request, reply) => {
    const origin = request.headers.origin ?? `${request.protocol}://${request.host}`;
    if (github.registration.origin !== origin) {
      throw new HttpError(400, '请使用配置的 Halo 地址连接 GitHub。');
    }
    const authorization = github.beginAuthorization();
    const { cookie, ...body } = authorization;
    return reply.header('set-cookie', cookie).send(body);
  });
  server.get(githubRegistrationPath, { logLevel: 'silent' }, async (request, reply) => {
    try {
      const installation = await github.completeRegistration(request.query, request.headers.cookie);
      return reply.header('set-cookie', installation.cookie).code(303).redirect(installation.url);
    } catch {
      return reply.header('set-cookie', github.registration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });
  server.get(githubInstalledPath, { logLevel: 'silent' }, async (request, reply) => {
    try {
      const authorization = github.completeInstallation(request.query, request.headers.cookie);
      return reply.header('set-cookie', [github.registration.cookie('', 0), authorization.cookie]).code(303).redirect(authorization.url);
    } catch {
      return reply.header('set-cookie', github.registration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });
  // Authorization codes and state must never appear in request logs.
  server.get(githubCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    let result = 'connected';
    try { await github.completeAuthorization(request.query, request.headers.cookie); }
    catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (github.oauth) reply.header('set-cookie', github.oauth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&github=${result}`);
  });
  server.put('/api/connectors/github', async (request) => github.connect(request.body));
  server.post('/api/connectors/github/check', async () => github.check());
  server.delete('/api/connectors/github', async () => github.disconnect());
  server.get('/api/connectors/google', async () => google.status());
  server.post('/api/connectors/google/oauth', async (request, reply) => {
    const { service } = z.object({ service: googleService }).strict().parse(request.body);
    if (!google.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    const origin = request.headers.origin ?? `${request.protocol}://${request.host}`;
    if (new URL(google.oauth.config.callbackUrl).origin !== origin) throw new HttpError(400, '请使用配置的 Halo 地址连接 Google。');
    const { cookie, ...body } = google.beginAuthorization(service);
    return reply.header('set-cookie', cookie).send(body);
  });
  server.get(googleCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    let result = 'connected';
    try { await google.completeAuthorization(request.query, request.headers.cookie); }
    catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired'
        : error instanceof HttpError && error.statusCode === 409 ? 'changed' : 'failed';
    }
    if (google.oauth) reply.header('set-cookie', google.oauth.cookie('', 0));
    const parsed = z.object({ state: googleOAuthState }).safeParse(request.query);
    const fragment = new URLSearchParams({ googleOAuth: parsed.success ? parsed.data.state : '', result });
    return reply.code(303).redirect(`/settings?section=connectors#${fragment}`);
  });
  server.post('/api/connectors/google/oauth/cancel', { logLevel: 'silent' }, async (request) => {
    const { state } = z.object({ state: googleOAuthState }).strict().parse(request.body);
    google.cancelAuthorization(state);
    return empty;
  });
  server.post('/api/connectors/google/:service/check', async (request) => google.check(z.object({ service: googleService }).parse(request.params).service));
  server.delete('/api/connectors/google/:service', async (request) => {
    const result = google.disable(z.object({ service: googleService }).parse(request.params).service);
    void runtime.tick();
    return result;
  });
  server.delete('/api/connectors/google', async () => google.disconnect());
  server.get('/api/permissions', async () => store.getPermissions());
  server.put('/api/permissions', async (request) => {
    const result = store.setPermissions(permissions.partial().parse(request.body));
    void runtime.tick();
    return result;
  });
  server.get('/api/access-requests', async () => store.listAccessRequests());
  server.post('/api/access-requests/:id/decision', async (request) => {
    const { decision } = z.object({ decision: z.enum(['approved', 'rejected']) }).strict().parse(request.body);
    const result = store.decideAccessRequest(routeId.parse(request.params).id, decision);
    void runtime.tick();
    return accessRequest.parse(result);
  });
  server.get('/api/data/summary', async () => store.dataSummary());
  server.get('/api/data/memory', async (_request, reply) => {
    const data = memoryArchive.safeParse(store.exportMemory());
    if (!data.success) throw new HttpError(413, '记忆超过单次导入上限，请使用业务数据导出。');
    const output = JSON.stringify(data.data, null, 2);
    if (Buffer.byteLength(output) > MAX_MEMORY_IMPORT_BYTES) throw new HttpError(413, '记忆超过 8 MB，请使用业务数据导出。');
    return reply.type('application/json').header('content-disposition', 'attachment; filename="halo-memory.json"').send(output);
  });
  server.post('/api/data/memory', { bodyLimit: MAX_MEMORY_IMPORT_BYTES + 1024 }, async (request) => {
    const input = memoryImport.parse(request.body);
    return store.importMemory(input.memory, input.key);
  });
  server.get('/api/data/export', async (request, reply) => {
    if (request.headers['x-halo-request'] !== '1') throw new HttpError(403, '请求来源无效。');
    await beginMaintenance();
    let released = false;
    function releaseExport() {
      if (released) return;
      released = true;
      endMaintenance();
    }
    async function* records() {
      try {
        yield JSON.stringify({ kind: 'manifest', version: 1, exportedAt: new Date().toISOString(), format: 'halo-ndjson' }) + '\n';
        for (const record of store.exportRecords()) yield JSON.stringify(record) + '\n';
        yield JSON.stringify({ kind: 'githubConnection', value: github.status() }) + '\n';
        yield JSON.stringify({ kind: 'googleConnections', value: google.status() }) + '\n';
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
    return reply.type('application/x-ndjson').header('content-disposition', 'attachment; filename="halo-data.ndjson"').send(stream);
  });
  server.post('/api/data/reset', async (request) => {
    z.object({ confirmation: z.literal('重置 Halo') }).strict().parse(request.body);
    await beginMaintenance();
    let staged: string | undefined;
    let replacement: Awaited<ReturnType<typeof openWorkspace>> | undefined;
    try {
      try {
        try { await runtime.close(); } finally { store.close(); }
        staged = await stageWorkspace(config.dataDir);
        replacement = await openWorkspace();
        await replacement.runtime.pauseAdmission();
        await replacement.runtime.start();
      } catch (error) {
        if (error instanceof WorkspaceRecoveryError) {
          healthy = false;
          server.log.error(error.message);
          options.onFatal?.(server);
          throw new HttpError(503, '重置文件恢复失败，服务已停止接收数据操作，请检查数据目录中的 .reset- 文件夹。');
        }
        if (replacement) { try { await replacement.runtime.close(); } finally { replacement.store.close(); } }
        try {
          if (staged) await restoreWorkspace(config.dataDir, staged);
          ({ store, runtime, github, google } = await openWorkspace());
          await runtime.pauseAdmission();
          await runtime.start();
          watchRuntime(runtime);
        } catch {
          healthy = false;
          options.onFatal?.(server);
          throw new HttpError(503, '重置和恢复启动失败，服务已停止接收数据操作，请检查服务日志和数据目录。');
        }
        server.log.error({ errorType: error instanceof Error ? error.name : 'unknown' }, 'Workspace reset rolled back');
        throw new HttpError(500, '重置失败，原工作台已恢复。');
      }
      ({ store, runtime, github, google } = replacement);
      watchRuntime(runtime);
      if (staged) {
        try { await rm(staged, { recursive: true }); }
        catch { throw new HttpError(500, '新工作台已启动，但旧数据清理失败，请检查数据目录中的 .reset- 文件夹。'); }
      }
      return empty;
    } finally { endMaintenance(); }
  });

  if (existsSync(join(clientDirectory, 'index.html'))) {
    await server.register(fastifyStatic, { root: clientDirectory, wildcard: false });
    for (const route of ['/', '/runs', '/inbox', '/schedules', '/settings']) {
      if (route === '/') continue;
      server.get(route, async (_request, reply) => reply.sendFile('index.html'));
    }
  }
  try {
    await runtime.start();
  } catch (error) {
    await server.close();
    throw error;
  }
  return server;
}
