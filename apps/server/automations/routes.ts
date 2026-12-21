import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { followUpCommand, followUpCreate, followUpEnable, followUpResolve } from '../../../packages/contracts/index.ts';
import type { WatchRouteContext } from '../watches/routes.ts';
import type { WatchServiceId } from '../../../packages/contracts/watches.ts';

const params = z.object({ id: z.uuid() });

export function registerFollowUpRoutes(server: FastifyInstance, current: () => WatchRouteContext) {
  const snapshot = (service: WatchServiceId) => {
    const { connectors, demo } = current();
    return connectors.watchConnectorSnapshot(service, demo);
  };
  server.post('/api/follow-ups', async (request, reply) => {
    const { key, ...input } = followUpCreate.parse(request.body);
    const { followUps } = current().store;
    return reply.code(201).send(followUps.view(followUps.create(input, key), snapshot));
  });
  server.get('/api/follow-ups/:id', async request => {
    const { followUps } = current().store;
    return followUps.view(followUps.get(params.parse(request.params).id), snapshot);
  });
  for (const action of ['enable', 'pause', 'cancel', 'resolve'] as const) {
    server.post('/api/follow-ups/:id/' + action, async request => {
      const { store, watchWorker } = current();
      const { id } = params.parse(request.params);
      const command = action === 'resolve' ? followUpResolve.parse(request.body)
        : { decision: action, ...(action === 'enable' ? followUpEnable : followUpCommand).parse(request.body) };
      const { decision } = command;
      const result = store.followUps.change(id, decision, command, snapshot);
      if (result.source.kind !== 'check_in') {
        const child = store.followUps.currentWatch(id);
        if (child && (decision === 'pause' || decision === 'cancel' || decision === 'complete')
          && store.followUps.get(id).version === result.version) watchWorker.abortWatch(child);
        watchWorker.nudge();
      }
      return store.followUps.view(result, snapshot);
    });
  }
  server.delete('/api/follow-ups/:id', async request => {
    current().store.followUps.delete(params.parse(request.params).id, followUpCommand.parse(request.body));
    return { ok: true };
  });
}
