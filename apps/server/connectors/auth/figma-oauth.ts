import { callbackUrlSchema, OAuthStateStore } from './oauth-state.ts';
import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

export const figmaCallbackPath = '/api/connectors/figma/oauth/callback';
export const figmaScopes = [
  'current_user:read',
  'file_content:read',
  'file_comments:read',
  'file_comments:write',
] as const;

export const figmaOAuthConfig = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  callbackUrl: callbackUrlSchema(figmaCallbackPath, 'Figma'),
});
export type FigmaOAuthConfig = z.infer<typeof figmaOAuthConfig>;

export const figmaCredential = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
  clientId: z.string().min(1),
});
export type FigmaCredential = z.infer<typeof figmaCredential>;

const tokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string().optional(),
  user_id: z.union([z.number(), z.string()]).optional(),
  user_id_string: z.string().optional(),
});

type Pending = { verifier: string; generation: number };

export class FigmaOAuth {
  readonly config: FigmaOAuthConfig;
  readonly #pending: OAuthStateStore<Pending>;

  constructor(config: FigmaOAuthConfig) {
    this.config = config;
    this.#pending = new OAuthStateStore({
      provider: 'figma', callbackUrl: config.callbackUrl,
      busy: 'Figma 授权请求过多，请稍后重试。',
      expired: 'Figma 授权已过期或校验失败，请重新连接。',
      denied: 'Figma 授权已取消。',
    });
  }

  cookie(state: string, maxAge?: number): string {
    return this.#pending.cookie(state, maxAge);
  }

  begin(generation: number) {
    const verifier = randomBytes(32).toString('base64url');
    const state = this.#pending.begin({ verifier, generation });
    const url = new URL('https://www.figma.com/oauth');
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.callbackUrl,
      scope: figmaScopes.join(' '),
      state,
      response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.href, cookie: this.cookie(state) };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const { pending, code } = this.#pending.consume(query, cookies);
    const token = await this.exchange({
      grant_type: 'authorization_code',
      code,
      code_verifier: pending.verifier,
      redirect_uri: this.config.callbackUrl,
    });
    if (!token.refresh_token) throw new HttpError(401, 'Figma 未返回刷新凭据，请重新授权。');
    return { token: { ...token, refresh_token: token.refresh_token }, generation: pending.generation };
  }

  async exchange(parameters: Record<string, string>) {
    try {
      const response = await fetch('https://api.figma.com/v1/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          ...parameters,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        let errorCode: string | undefined;
        try {
          const parsedError = z.object({ error: z.string().optional(), err: z.string().optional() }).safeParse(await readBoundedJson(response, oauthMaxBytes));
          if (parsedError.success) errorCode = parsedError.data.error ?? parsedError.data.err;
        } catch {
          await response.body?.cancel();
        }
        if (response.status === 429) throw new HttpError(429, 'Figma 请求过于频繁，请稍后重试。');
        if (response.status === 401 || errorCode === 'invalid_grant' || errorCode === 'invalid_token') {
          throw new HttpError(401, 'Figma 授权已失效，请重新连接。');
        }
        throw new HttpError(502, 'Figma 授权失败，请重新连接。');
      }
      const parsed = tokenResponse.safeParse(await readBoundedJson(response, oauthMaxBytes));
      if (!parsed.success) throw new HttpError(502, 'Figma 返回了无法识别的授权数据。');
      return parsed.data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, '无法连接 Figma，请检查网络后重试。');
    }
  }
}
