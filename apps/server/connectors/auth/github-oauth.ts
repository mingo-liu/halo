import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

export const githubCallbackPath = '/api/connectors/github/oauth/callback';
export const githubOAuthConfig = z.object({
  clientId: z.string().min(1), clientSecret: z.string().min(1),
  callbackUrl: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === githubCallbackPath
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  }, 'GitHub callback must use HTTPS or loopback HTTP and the Halo callback path.'),
});
export type GitHubOAuthConfig = z.infer<typeof githubOAuthConfig>;
export const refreshableCredential = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1),
  expiresAt: z.number(), refreshExpiresAt: z.number(),
});
const invalidGrant = z.object({ error: z.enum(['bad_refresh_token', 'invalid_grant', 'bad_verification_code', 'incorrect_client_credentials']) });
const tokenResponse = z.union([
  z.object({ access_token: z.string().min(1), expires_in: z.number().int().positive(),
    refresh_token: z.string().min(1), refresh_token_expires_in: z.number().int().positive() }),
  z.object({ access_token: z.string().min(1), expires_in: z.undefined(), refresh_token: z.undefined() }),
]);
const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(500).optional(), error: z.string().max(100).optional(),
});
const lifetime = 10 * 60_000;
type Pending = { verifier: string; generation: number; expiresAt: number };

export class GitHubOAuth {
  readonly config: GitHubOAuthConfig;
  readonly #pending = new Map<string, Pending>();

  constructor(config: GitHubOAuthConfig) { this.config = config; }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_github_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  begin(generation: number) {
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, 'GitHub 授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.#pending.set(state, { verifier, generation, expiresAt: Date.now() + lifetime });
    const url = new URL('https://github.com/login/oauth/authorize');
    url.search = new URLSearchParams({
      client_id: this.config.clientId, redirect_uri: this.config.callbackUrl, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, cookie: this.cookie(state) };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const parsed = callback.safeParse(query);
    const name = this.config.callbackUrl.startsWith('https:') ? '__Host-halo_github_oauth=' : 'halo_github_oauth=';
    const values = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(name)) ?? [];
    if (!parsed.success || values.length !== 1 || values[0]?.slice(name.length) !== parsed.data.state) {
      throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.expiresAt <= Date.now()) throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    if (parsed.data.error) throw new HttpError(403, 'GitHub 授权已取消。');
    if (!parsed.data.code) throw new HttpError(400, 'GitHub 授权已过期或校验失败，请重新连接。');
    const credential = await this.exchange({ code: parsed.data.code, redirect_uri: this.config.callbackUrl, code_verifier: pending.verifier });
    return { credential, generation: pending.generation };
  }

  async exchange(parameters: Record<string, string>): Promise<string | z.infer<typeof refreshableCredential>> {
    try {
      const response = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...parameters }),
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok && response.status !== 400) {
        await response.body?.cancel();
        throw new HttpError(response.status === 401 ? 401 : 502, 'GitHub 授权失败，请重新连接。');
      }
      const body: unknown = await readBoundedJson(response, oauthMaxBytes);
      // GitHub can return OAuth errors in a successful HTTP response.
      if (invalidGrant.safeParse(body).success) {
        throw new HttpError(401, 'GitHub 授权失败，请重新连接。');
      }
      if (!response.ok) throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
      const parsed = tokenResponse.safeParse(body);
      if (!parsed.success) throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
      const token = parsed.data;
      return token.expires_in === undefined ? token.access_token : {
        accessToken: token.access_token, refreshToken: token.refresh_token,
        expiresAt: Date.now() + token.expires_in * 1000, refreshExpiresAt: Date.now() + token.refresh_token_expires_in * 1000,
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'GitHub 授权失败，请重新连接。');
    }
  }
}
