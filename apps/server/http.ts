import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { ConversationView, ConversationWatch } from '@earendil-works/pi-durable';
import {
  accessRequest, approval, id, isTerminal, MAX_FILES, permissions, preferences, prompt, run, scheduleInput, threadUpdate, title, uploadFile,
} from '../../packages/contracts/index.ts';
import type { Config } from './config.ts';
import { acquireDataLock } from './data-lock.ts';
import { HttpError, required } from './errors.ts';
import { AgentRuntime } from './runtime.ts';
import { Store } from './store.ts';
import { parseFiles } from './attachments.ts';
import { modelProvider } from './provider.ts';
import { GitHubConnector } from './github.ts';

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
  try {
    store = new Store(join(config.dataDir, 'app.sqlite'));
    github = new GitHubConnector(store, config.dataDir);
    try {
      runtime = await AgentRuntime.open(store, config, {
        report(error, runId) {
          server.log.warn({ runId, errorType: error instanceof Error ? error.name : 'runtime_report' }, 'Agent runtime event');
        },
        completion(event) { server.log.info(event, 'Agent task finished'); },
      }, github);
    } catch (error) {
      store.close();
      throw error;
    }
  } catch (error) {
    release();
    throw error;
  }

  const streams = new Set<() => void>();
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
    reply.header('content-security-policy', "default-src 'self'; object-src 'none'; img-src 'self' data: blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const path = request.url.split('?')[0];
    if (!path?.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const expectedOrigin = config.origin ?? `${request.protocol}://${request.host}`;
      const origin = request.headers.origin;
      if (request.headers['x-halo-request'] !== '1' || (origin !== undefined && origin !== expectedOrigin)) {
        throw new HttpError(403, '请求来源无效。');
      }
    }
  });

  let healthy = true;
  void runtime.closed.then((end) => {
    if (end.kind !== 'failed') return;
    healthy = false;
    server.log.error('Agent storage closed after a failure');
    options.onFatal?.(server);
  });
  server.get('/health', async (_request, reply) => healthy ? empty : reply.code(503).send({ ok: false }));
  server.get('/api/config', async () => ({ demo: config.demo }));

  server.get('/api/threads', async () => store.listThreads());
  server.post('/api/threads', async (request, reply) => {
    const input = z.object({ title }).parse(request.body);
    return reply.code(201).send(store.createThread(input.title));
  });
  server.patch('/api/threads/:id', async (request) => {
    return store.updateThread(routeId.parse(request.params).id, threadUpdate.parse(request.body));
  });
  server.delete('/api/threads/:id', async (request) => {
    store.deleteThread(routeId.parse(request.params).id);
    return empty;
  });
  server.post('/api/threads/:id/runs', { bodyLimit: 28 * 1024 * 1024 }, async (request, reply) => {
    const { id: threadId } = routeId.parse(request.params);
    required(store.getThread(threadId));
    const input = manualInput.parse(request.body);
    const files = await parseFiles(input.files);
    if (!acceptsImages && files.some((file) => file.mediaType.startsWith('image/'))) throw new HttpError(415, '当前模型不支持图片，请配置支持图片的模型后重试。');
    const item = store.createRun({ threadId, prompt: input.prompt, requestKey: input.key, trigger: 'manual', files });
    void runtime.tick();
    return reply.code(202).send(run.parse(item));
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
    const item = store.createRun({
      threadId: previous.threadId, prompt: previous.prompt, requestKey: key, trigger: 'manual', retryOf: previousId, files: store.filesForRun(previousId),
    });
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
  server.put('/api/connectors/github', async (request) => github.connect(request.body));
  server.post('/api/connectors/github/check', async () => github.check());
  server.delete('/api/connectors/github', async () => github.disconnect());
  server.get('/api/permissions', async () => store.getPermissions());
  server.put('/api/permissions', async (request) => {
    const result = store.setPermissions(permissions.parse(request.body));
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
