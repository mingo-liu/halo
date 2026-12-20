import { callbackUrlSchema, OAuthStateStore } from './oauth-state.ts';
import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

export const githubCallbackPath = '/api/connectors/github/oauth/callback';
export const githubOAuthConfig = z.object({
  clientId: z.string().min(1), clientSecret: z.string().min(1),
  callbackUrl: callbackUrlSchema(githubCallbackPath, 'GitHub'),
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
type Pending = { verifier: string; generation: number };

export class GitHubOAuth {
  readonly config: GitHubOAuthConfig;
  readonly #pending: OAuthStateStore<Pending>;

  constructor(config: GitHubOAuthConfig) {
    this.config = config;
    this.#pending = new OAuthStateStore({
      provider: 'github', callbackUrl: config.callbackUrl, maxCodeLength: 500,
      busy: 'GitHub 授权请求过多，请稍后重试。',
      expired: 'GitHub 授权已过期或校验失败，请重新连接。',
      denied: 'GitHub 授权已取消。',
    });
  }

  cookie(state: string, maxAge?: number): string {
    return this.#pending.cookie(state, maxAge);
  }

  begin(generation: number) {
    const verifier = randomBytes(32).toString('base64url');
    const state = this.#pending.begin({ verifier, generation });
    const url = new URL('https://github.com/login/oauth/authorize');
    url.search = new URLSearchParams({
      client_id: this.config.clientId, redirect_uri: this.config.callbackUrl, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, cookie: this.cookie(state) };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const { pending, code } = this.#pending.consume(query, cookies);
    const credential = await this.exchange({ code, redirect_uri: this.config.callbackUrl, code_verifier: pending.verifier });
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
        if (response.status === 429) throw new HttpError(429, 'GitHub 授权请求过多，请稍后重试。');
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
