import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { googleAuthorizationRequest, googleOAuthState, googleService } from '../../../packages/contracts/google.ts';
import type { AgentRuntime } from '../agent/runtime.ts';
import { HttpError } from '../errors.ts';
import type { GitHubConnector } from './github/github.ts';
import { githubCallbackPath } from './github/github-oauth.ts';
import { githubInstalledPath, githubRegistrationPath } from './github/github-registration.ts';
import { googleOAuthNotConfigured } from './google/google.ts';
import type { GoogleConnector } from './google/google.ts';
import { googleCallbackPath } from './google/google-oauth.ts';

const empty = { ok: true };

export function registerConnectorRoutes(
  server: FastifyInstance,
  current: () => { github: GitHubConnector; google: GoogleConnector; runtime: AgentRuntime },
) {
  server.get('/api/connectors/github', async () => current().github.status());
  server.get('/api/connectors/github/oauth', async () => ({ configured: current().github.oauth !== undefined }));
  server.post('/api/connectors/github/oauth', async (request, reply) => {
    const { github } = current();
    const origin = request.headers.origin ?? `${request.protocol}://${request.host}`;
    if (github.registration.origin !== origin) {
      throw new HttpError(400, '请使用配置的 Halo 地址连接 GitHub。');
    }
    const authorization = github.beginAuthorization();
    const { cookie, ...body } = authorization;
    return reply.header('set-cookie', cookie).send(body);
  });
  server.get(githubRegistrationPath, { logLevel: 'silent' }, async (request, reply) => {
    const { github } = current();
    try {
      const installation = await github.completeRegistration(request.query, request.headers.cookie);
      return reply.header('set-cookie', installation.cookie).code(303).redirect(installation.url);
    } catch {
      return reply.header('set-cookie', github.registration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });
  server.get(githubInstalledPath, { logLevel: 'silent' }, async (request, reply) => {
    const { github } = current();
    try {
      const authorization = github.completeInstallation(request.query, request.headers.cookie);
      return reply.header('set-cookie', [github.registration.cookie('', 0), authorization.cookie]).code(303).redirect(authorization.url);
    } catch {
      return reply.header('set-cookie', github.registration.cookie('', 0)).code(303).redirect('/settings?section=connectors&github=failed');
    }
  });
  // Authorization codes and state must never appear in request logs.
  server.get(githubCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { github } = current();
    let result = 'connected';
    try { await github.completeAuthorization(request.query, request.headers.cookie); }
    catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired' : 'failed';
    }
    if (github.oauth) reply.header('set-cookie', github.oauth.cookie('', 0));
    return reply.code(303).redirect(`/settings?section=connectors&github=${result}`);
  });
  server.put('/api/connectors/github', async (request) => current().github.connect(request.body));
  server.post('/api/connectors/github/check', async () => current().github.check());
  server.delete('/api/connectors/github', async () => current().github.disconnect());

  server.get('/api/connectors/google', async () => current().google.status());
  server.post('/api/connectors/google/oauth', async (request, reply) => {
    const { google } = current();
    const input = googleAuthorizationRequest.parse(request.body);
    if (!google.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    const origin = request.headers.origin ?? `${request.protocol}://${request.host}`;
    if (new URL(google.oauth.config.callbackUrl).origin !== origin) throw new HttpError(400, '请使用配置的 Halo 地址连接 Google。');
    const { cookie, ...body } = google.beginAuthorization('service' in input ? input.service : input.gmailPermissions, 'granular' in input);
    return reply.header('set-cookie', cookie).send(body);
  });
  server.get(googleCallbackPath, { logLevel: 'silent' }, async (request, reply) => {
    const { google } = current();
    let result = 'connected';
    let reviewCookie: string | undefined;
    try { reviewCookie = await google.completeAuthorization(request.query, request.headers.cookie); }
    catch (error) {
      result = error instanceof HttpError && error.statusCode === 403 ? 'denied'
        : error instanceof HttpError && error.statusCode === 400 ? 'expired'
        : error instanceof HttpError && error.statusCode === 409 ? 'changed' : 'failed';
    }
    if (google.oauth) reply.header('set-cookie', [google.oauth.cookie('', 0), ...(reviewCookie ? [reviewCookie] : [])]);
    const parsed = z.object({ state: googleOAuthState }).safeParse(request.query);
    const fragment = new URLSearchParams({ googleOAuth: parsed.success ? parsed.data.state : '', result });
    return reply.code(303).redirect(`/settings?section=connectors#${fragment}`);
  });
  server.post('/api/connectors/google/oauth/cancel', { logLevel: 'silent' }, async (request) => {
    const { state } = z.object({ state: googleOAuthState }).strict().parse(request.body);
    current().google.cancelAuthorization(state);
    return empty;
  });
  server.post('/api/connectors/google/:service/check', async (request) => current().google.check(z.object({ service: googleService }).parse(request.params).service));
  server.delete('/api/connectors/google/gmail-permissions', async () => {
    const { google, runtime } = current();
    const result = google.disable('gmail', 'gmailSend');
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
  });
  server.delete('/api/connectors/google/:service', async (request) => {
    const { google, runtime } = current();
    const result = google.disable(z.object({ service: googleService }).parse(request.params).service);
    runtime.notifyAllRuns();
    void runtime.tick();
    return result;
  });
  server.delete('/api/connectors/google', async () => current().google.disconnect());
}
