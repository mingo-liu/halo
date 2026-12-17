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
    const result = await connectors.disconnectProvider(providerId);
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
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

  server.get(githubCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors, runtime } = current();
    let result = 'connected';
    try {
      await connectors.completeGitHubAuthorization(request.query, request.headers.cookie);
      runtime.notifyAllRuns();
      void runtime.tick();
    } catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (connectors.githubOAuth) reply.header('set-cookie', connectors.githubOAuth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&github=${result}`);
  });

  server.get(figmaCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors, runtime } = current();
    let result = 'connected';
    try {
      await connectors.completeFigmaAuthorization(request.query, request.headers.cookie);
      runtime.notifyAllRuns();
      void runtime.tick();
    } catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (connectors.figmaOAuth) reply.header('set-cookie', connectors.figmaOAuth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&figma=${result}`);
  });

  server.get(googleCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors, runtime } = current();
    let result = 'connected';
    let reviewCookie: string | undefined;
    try {
      reviewCookie = await connectors.completeGoogleAuthorization(request.query, request.headers.cookie);
      runtime.notifyAllRuns();
      void runtime.tick();
    } catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired'
        : error instanceof HttpError && error.statusCode === 409 ? 'changed' : 'failed';
    }
    if (connectors.googleOAuth) reply.header('set-cookie', [connectors.googleOAuth.cookie('', 0), ...(reviewCookie ? [reviewCookie] : [])]);
    const parsed = z.object({ state: googleOAuthState }).safeParse(request.query);
    const fragment = new URLSearchParams({ googleOAuth: parsed.success ? parsed.data.state : '', result });
    return reply.code(303).redirect(`/settings?section=connectors#${fragment}`);
  });

  server.get(slackCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors, runtime } = current();
    let result = 'connected';
    try {
      await connectors.completeSlackAuthorization(request.query, request.headers.cookie);
      runtime.notifyAllRuns();
      void runtime.tick();
    } catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (connectors.slackOAuth) reply.header('set-cookie', connectors.slackOAuth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&slack=${result}`);
  });

  server.get(feishuCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { connectors, runtime } = current();
    let result = 'connected';
    try {
      await connectors.completeFeishuAuthorization(request.query, request.headers.cookie);
      runtime.notifyAllRuns();
      void runtime.tick();
    } catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (connectors.feishuOAuth) reply.header('set-cookie', connectors.feishuOAuth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&feishu=${result}`);
  });
}
