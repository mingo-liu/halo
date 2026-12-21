import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { connectorAuthorizeCancel, connectorId } from '../../../packages/contracts/connectors.ts';
import { googleOAuthState } from '../../../packages/contracts/google.ts';
import type { AgentRuntime } from '../agent/runtime.ts';
import { HttpError } from '../errors.ts';
import { feishuCallbackPath } from './auth/feishu-oauth.ts';
import { figmaCallbackPath } from './auth/figma-oauth.ts';
import { githubCallbackPath } from './auth/github-oauth.ts';
import { githubInstalledPath, githubRegistrationPath } from './auth/github-registration.ts';
import { googleCallbackPath } from './auth/google-oauth.ts';
import { slackCallbackPath } from './auth/slack-oauth.ts';
import type { ConnectorManager } from './manager.ts';

const empty = { ok: true };
const connectorParams = z.object({ id: connectorId });
const providerParams = z.object({ providerId: connectorId });

export function registerConnectorRoutes(
  server: FastifyInstance,
  current: () => { connectors: ConnectorManager; runtime: AgentRuntime },
) {
  server.get('/api/connectors', async () => current().connectors.listViews());
  server.get('/api/connectors/:id', async (request) => {
    const { id } = connectorParams.parse(request.params);
    return current().connectors.view(id);
  });

  server.post('/api/connectors/:id/authorize', async (request, reply) => {
    const { id } = connectorParams.parse(request.params);
    const origin = request.headers.origin ?? `${request.protocol}://${request.host}`;
    const authorization = current().connectors.beginAuthorize(id, origin, request.body);
    const { cookie, ...body } = authorization;
    return reply.header('set-cookie', cookie).send(body);
  });

  server.post('/api/connectors/:id/authorize/cancel', { logLevel: 'silent' }, async (request) => {
    const { id } = connectorParams.parse(request.params);
    const { state } = connectorAuthorizeCancel.parse(request.body);
    current().connectors.cancelAuthorization(id, state);
    return empty;
  });

  server.put('/api/connectors/:id/token', async (request) => {
    const { id } = connectorParams.parse(request.params);
    const { connectors, runtime } = current();
    const result = await connectors.connectWithToken(id, request.body);
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
  });

  server.post('/api/connectors/:id/check', async (request) => {
    const { id } = connectorParams.parse(request.params);
    return current().connectors.check(id);
  });

  server.delete('/api/connectors/:id', async (request) => {
    const { id } = connectorParams.parse(request.params);
    const { connectors, runtime } = current();
    const result = connectors.disconnectService(id);
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
  });

  server.delete('/api/connectors/providers/:providerId', async (request) => {
    const { providerId } = providerParams.parse(request.params);
    const { connectors, runtime } = current();
    try {
      return await connectors.disconnectProvider(providerId);
    } finally {
      // Local services can be disabled even when remote revocation fails.
      runtime.notifyAllRuns();
      void runtime.tick();
    }
  });

  // Authorization codes and state must never appear in request logs.
  server.get(githubRegistrationPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors } = current();
    try {
      const installation = await connectors.completeGitHubRegistration(request.query, request.headers.cookie);
      return reply.header('set-cookie', installation.cookie).code(303).redirect(installation.url);
    } catch {
      return reply.header('set-cookie', connectors.githubRegistration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });

  server.get(githubInstalledPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors } = current();
    try {
      const authorization = connectors.completeGitHubInstallation(request.query, request.headers.cookie);
      return reply.header('set-cookie', [connectors.githubRegistration.cookie('', 0), authorization.cookie]).code(303).redirect(authorization.url);
    } catch {
      return reply.header('set-cookie', connectors.githubRegistration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });

  function registerOAuthCallback(
    path: string,
    provider: 'github' | 'figma' | 'google' | 'slack' | 'feishu',
    complete: (manager: ConnectorManager, query: unknown, cookies?: string) => Promise<void | string | undefined>,
  ) {
    server.get(path, { logLevel: 'silent' }, async (request, reply) => {
      const { connectors, runtime } = current();
      let result = 'connected';
      let reviewCookie: string | void = undefined;
      try {
        reviewCookie = await complete(connectors, request.query, request.headers.cookie);
        runtime.notifyAllRuns();
        void runtime.tick();
      } catch (error) {
        const status = error instanceof HttpError ? error.statusCode : undefined;
        result = status === 403 ? 'denied' : status === 400 ? 'expired'
          : provider === 'google' && status === 409 ? 'changed' : 'failed';
      }
      const oauth = connectors[`${provider}OAuth`];
      if (oauth) {
        const clear = oauth.cookie('', 0);
        reply.header('set-cookie', reviewCookie ? [clear, reviewCookie] : clear);
      }
      if (provider === 'google') {
        const parsed = z.object({ state: googleOAuthState }).safeParse(request.query);
        const fragment = new URLSearchParams({ googleOAuth: parsed.success ? parsed.data.state : '', result });
        return reply.code(303).redirect(`/settings?section=connectors#${fragment}`);
      }
      return reply.code(303).redirect(`/settings?section=connectors&${provider}=${result}`);
    });
  }

  registerOAuthCallback(githubCallbackPath, 'github', (manager, query, cookies) => manager.completeGitHubAuthorization(query, cookies));
  registerOAuthCallback(figmaCallbackPath, 'figma', (manager, query, cookies) => manager.completeFigmaAuthorization(query, cookies));
  registerOAuthCallback(googleCallbackPath, 'google', (manager, query, cookies) => manager.completeGoogleAuthorization(query, cookies));
  registerOAuthCallback(slackCallbackPath, 'slack', (manager, query, cookies) => manager.completeSlackAuthorization(query, cookies));
  registerOAuthCallback(feishuCallbackPath, 'feishu', (manager, query, cookies) => manager.completeFeishuAuthorization(query, cookies));
}
