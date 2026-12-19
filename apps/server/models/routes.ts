import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authAnswer, modelSelection, providerConfiguration, providerId, toolDefaultUpdate } from '../../../packages/contracts/providers.ts';
import type { AuthSession } from '../../../packages/contracts/providers.ts';
import type { ModelService } from './service.ts';

export function registerModelRoutes(server: FastifyInstance, current: () => ModelService) {
  const params = z.object({ providerId });
  const sessionParams = z.object({ sessionId: z.uuid() });
  const streams = new Set<() => void>();
  server.addHook('preClose', async () => { for (const stop of streams) stop(); });
  server.get('/api/providers', async () => current().catalog());
  server.get('/api/providers/defaults', async () => current().defaults());
  server.put('/api/providers/defaults', async (request) => current().setDefaults(request.body));
  server.put('/api/providers/defaults/tools', async (request) => current().setToolDefault(toolDefaultUpdate.parse(request.body).tools));
  server.patch('/api/providers/defaults', async (request) => current().setChatDefault(modelSelection.parse(request.body)));
  server.post('/api/providers/custom', { logLevel: 'silent' }, async (request, reply) => reply.code(201).send(await current().createCustom(request.body)));
  server.get('/api/providers/:providerId/models', async (request) => current().listModels(params.parse(request.params).providerId));
  server.post('/api/providers/:providerId/refresh', async (request) => current().refresh(params.parse(request.params).providerId, AbortSignal.timeout(25000)));
  server.post('/api/providers/:providerId/auth', { logLevel: 'silent' }, async (request, reply) => {
    const { type, values } = providerConfiguration.extend({ type: z.enum(['api_key', 'oauth']) }).parse(request.body);
    return reply.code(201).send(current().startLogin(params.parse(request.params).providerId, type, values));
  });
  server.delete('/api/providers/:providerId', { logLevel: 'silent' }, async (request) => {
    await current().disconnect(params.parse(request.params).providerId);
    return { ok: true };
  });
  server.post('/api/providers/test', { logLevel: 'silent' }, async (request) => current().test(modelSelection.parse(request.body)));
  server.get('/api/provider-auth/:sessionId', { logLevel: 'silent' }, async (request) => current().sessions.get(sessionParams.parse(request.params).sessionId));
  server.post('/api/provider-auth/:sessionId/answer', { logLevel: 'silent' }, async (request) => {
    const input = authAnswer.parse(request.body);
    return current().sessions.answer(sessionParams.parse(request.params).sessionId, input.promptId, input.value);
  });
  server.delete('/api/provider-auth/:sessionId', { logLevel: 'silent' }, async (request) => {
    const { sessionId } = sessionParams.parse(request.params);
    current().sessions.cancel(sessionId);
    return { ok: true };
  });
  server.get('/api/provider-auth/:sessionId/events', { logLevel: 'silent' }, async (request, reply) => {
    const { sessionId } = sessionParams.parse(request.params);
    const sessions = current().sessions;
    const initial = sessions.get(sessionId);
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'referrer-policy': 'no-referrer' });
    response.flushHeaders();
    let previous = '';
    let closed = false;
    let unsubscribe = () => {};
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    function stop() {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
      streams.delete(stop);
      response.end();
    }
    function send(view: AuthSession) {
      if (closed) return;
      try {
        const payload = JSON.stringify(view);
        if (response.writableLength > 128000) { stop(); return; }
        if (payload !== previous) {
          response.write(`event: snapshot\ndata: ${payload}\n\n`);
          previous = payload;
        }
        if (view.status !== 'pending') stop();
      } catch {
        stop();
      }
    }
    streams.add(stop);
    response.on('close', stop);
    if (initial.status === 'pending') {
      unsubscribe = sessions.subscribe(sessionId, send);
      heartbeat = setInterval(() => {
        if (closed || response.destroyed) { stop(); return; }
        response.write(': ping\n\n');
      }, 15000);
      heartbeat.unref();
    }
    send(initial);
  });
}
