import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  calendarId,
  calendarWatchCandidatesResponse,
  gmailWatchCandidatesResponse,
  id,
  watchCreateRequest,
  watchEnableRequest,
  watchEventsPage,
  watchServiceForRule,
  watchTimezone,
  watchUpdateRequest,
  watchVersionRequest,
} from '../../../packages/contracts/index.ts';
import type { ConnectorManager } from '../connectors/manager.ts';
import { required } from '../errors.ts';
import type { Store } from '../storage/store.ts';
import type { WatchWorker } from './worker.ts';

function disconnectSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once('close', () => controller.abort());
  if (reply.raw.destroyed) controller.abort();
  return controller.signal;
}

const routeId = z.object({ id });
const empty = { ok: true };

const eventsQuery = z.object({
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const gmailCandidatesQuery = z.object({
  query: z.string().trim().max(500).optional(),
});

const calendarCandidatesQuery = z.object({
  calendarId: calendarId.optional(),
  timezone: watchTimezone.optional(),
  daysAhead: z.coerce.number().int().min(1).max(60).optional(),
});

export type WatchRouteContext = {
  store: Store;
  connectors: ConnectorManager;
  watchWorker: WatchWorker;
  demo: boolean;
};

export function registerWatchRoutes(server: FastifyInstance, current: () => WatchRouteContext): void {
  const project = (watchId: string) => {
    const { store, connectors, demo } = current();
    const watch = required(store.watches.get(watchId), '找不到该关注规则。');
    const serviceId = watchServiceForRule(watch.input.rule);
    return store.watches.toView(watch, connectors.watchConnectorSnapshot(serviceId, demo));
  };

  server.get('/api/watches', async () => {
    const { store, connectors, demo } = current();
    return store.watches.listViews(connectors.watchConnectorSnapshots(demo));
  });

  server.get('/api/watches/candidates/gmail', async (request, reply) => {
    const { connectors, demo } = current();
    const { query } = gmailCandidatesQuery.parse(request.query);
    const result = await connectors.listGmailWatchCandidates({ query, demo, signal: disconnectSignal(reply) });
    return gmailWatchCandidatesResponse.parse(result);
  });

  server.get('/api/watches/candidates/calendar', async (request, reply) => {
    const { connectors, demo } = current();
    const query = calendarCandidatesQuery.parse(request.query);
    const timezone = query.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const result = await connectors.listCalendarWatchCandidates({
      calendarId: query.calendarId,
      timezone,
      daysAhead: query.daysAhead,
      signal: disconnectSignal(reply),
      demo,
    });
    return calendarWatchCandidatesResponse.parse(result);
  });

  server.post('/api/watches', async (request, reply) => {
    const { store } = current();
    const body = watchCreateRequest.parse(request.body);
    const created = store.watches.create(body.input, { key: body.key });
    return reply.code(201).send(project(created.id));
  });

  server.get('/api/watches/:id', async (request) => {
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    return project(watchId);
  });

  server.patch('/api/watches/:id', async (request) => {
    const { store, watchWorker } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const body = watchUpdateRequest.parse(request.body);
    const updated = store.watches.update(watchId, body.expectedVersion, body.input);
    watchWorker.abortWatch(watchId);
    if (updated.status === 'active') watchWorker.nudge();
    return project(updated.id);
  });

  server.post('/api/watches/:id/enable', async (request, reply) => {
    const { store, connectors, watchWorker, demo } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const body = watchEnableRequest.parse(request.body);
    const existing = required(store.watches.get(watchId), '找不到该关注规则。');
    const serviceId = watchServiceForRule(existing.input.rule);
    const updated = store.watches.enable(
      watchId,
      body.expectedVersion,
      body.serviceRevision,
      connectors.watchConnectorSnapshot(serviceId, demo),
    );
    watchWorker.nudge();
    return reply.code(202).send(project(updated.id));
  });

  server.post('/api/watches/:id/check', async (request, reply) => {
    const { store, watchWorker } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const check = store.watches.requestCheck(watchId);
    if (!check.inFlight && check.cooldownUntil === null) {
      watchWorker.nudge();
    }
    return reply.code(202).send(project(check.watch.id));
  });

  server.post('/api/watches/:id/pause', async (request) => {
    const { store, watchWorker } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const { expectedVersion } = watchVersionRequest.parse(request.body);
    const updated = store.watches.pause(watchId, expectedVersion);
    watchWorker.abortWatch(watchId);
    return project(updated.id);
  });

  server.post('/api/watches/:id/cancel', async (request) => {
    const { store, watchWorker } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const { expectedVersion } = watchVersionRequest.parse(request.body);
    const updated = store.watches.cancel(watchId, expectedVersion);
    watchWorker.abortWatch(watchId);
    return project(updated.id);
  });

  server.get('/api/watches/:id/events', async (request) => {
    const { store } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    const { cursor, limit } = eventsQuery.parse(request.query);
    return watchEventsPage.parse(store.watches.listEvents(watchId, { cursor, limit }));
  });

  server.delete('/api/watches/:id', async (request) => {
    const { store, watchWorker } = current();
    const watchId = current().store.watches.requirePublic(routeId.parse(request.params).id);
    watchWorker.abortWatch(watchId);
    store.watches.delete(watchId);
    return empty;
  });
}
