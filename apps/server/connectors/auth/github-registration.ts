import { matchesStateCookie } from './oauth-state.ts';
import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';
import { githubCallbackPath, githubOAuthConfig } from './github-oauth.ts';

export const githubRegistrationPath = '/api/connectors/github/registration/callback';
export const githubInstalledPath = '/api/connectors/github/registration/installed';
export const registeredGitHubApp = githubOAuthConfig.extend({ slug: z.string().regex(/^[a-z0-9-]+$/), installed: z.boolean() });
const conversion = z.object({ client_id: z.string().min(1), client_secret: z.string().min(1), slug: registeredGitHubApp.shape.slug });
const callback = z.object({ state: z.string().regex(/^[A-Za-z0-9_-]{43}$/), code: z.string().regex(/^[A-Za-z0-9_\-]+$/).max(200).optional() });
const lifetime = 10 * 60_000;

export class GitHubRegistration {
  readonly origin: string;
  readonly #pending = new Map<string, { kind: 'registration' | 'installation'; generation: number; expiresAt: number }>();

  constructor(origin: string) { this.origin = origin; }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.origin.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_github_setup=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  #start(kind: 'registration' | 'installation', generation: number) {
    githubOAuthConfig.parse({ clientId: 'setup', clientSecret: 'setup', callbackUrl: this.origin + githubCallbackPath });
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, 'GitHub 授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    this.#pending.set(state, { kind, generation, expiresAt: Date.now() + lifetime });
    return state;
  }

  #consume(kind: 'registration' | 'installation', query: unknown, cookies: string | undefined) {
    const parsed = callback.safeParse(query);
    const name = this.origin.startsWith('https:') ? '__Host-halo_github_setup=' : 'halo_github_setup=';
    if (!parsed.success || !matchesStateCookie(cookies, name, parsed.data.state)) {
      throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.kind !== kind || pending.expiresAt <= Date.now()) throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    return { ...parsed.data, generation: pending.generation };
  }

  begin(generation: number) {
    const state = this.#start('registration', generation);
    return {
      kind: 'form_post' as const,
      url: `https://github.com/settings/apps/new?state=${state}`,
      cookie: this.cookie(state),
      fields: {
        manifest: JSON.stringify({
          name: `Halo-${randomBytes(5).toString('hex')}`, url: this.origin,
          redirect_url: this.origin + githubRegistrationPath, callback_urls: [this.origin + githubCallbackPath],
          setup_url: this.origin + githubInstalledPath, public: false, request_oauth_on_install: false,
          // Omit hook_attributes: even an inactive hook requires a valid public URL.
          default_permissions: { metadata: 'read', issues: 'read' }, default_events: [],
        }),
      },
    };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const pending = this.#consume('registration', query, cookies);
    if (!pending.code) throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    try {
      const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(pending.code)}/conversions`, {
        method: 'POST', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10' },
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new HttpError(429, 'GitHub 授权请求过多，请稍后重试。');
        throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
      }
      const parsed = conversion.safeParse(await readBoundedJson(response, oauthMaxBytes));
      if (!parsed.success) throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
      return { generation: pending.generation, app: registeredGitHubApp.parse({
        clientId: parsed.data.client_id, clientSecret: parsed.data.client_secret, slug: parsed.data.slug,
        callbackUrl: this.origin + githubCallbackPath, installed: false,
      }) };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
    }
  }

  install(slug: string, generation: number) {
    const state = this.#start('installation', generation);
    return { kind: 'redirect' as const, url: `https://github.com/apps/${slug}/installations/new?state=${state}`, cookie: this.cookie(state) };
  }

  installed(query: unknown, cookies: string | undefined) { return this.#consume('installation', query, cookies).generation; }
}
