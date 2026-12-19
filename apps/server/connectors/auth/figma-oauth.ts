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
  callbackUrl: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === figmaCallbackPath
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  }, 'Figma callback must use HTTPS or loopback HTTP and the Halo callback path.'),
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

const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4000).optional(),
  error: z.string().max(100).optional(),
});

const lifetime = 10 * 60_000;
type Pending = { verifier: string; generation: number; expiresAt: number };

export class FigmaOAuth {
  readonly config: FigmaOAuthConfig;
  readonly #pending = new Map<string, Pending>();

  constructor(config: FigmaOAuthConfig) {
    this.config = config;
  }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_figma_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  begin(generation: number) {
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, 'Figma 授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.#pending.set(state, { verifier, generation, expiresAt: Date.now() + lifetime });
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
    const parsed = callback.safeParse(query);
    const name = this.config.callbackUrl.startsWith('https:') ? '__Host-halo_figma_oauth=' : 'halo_figma_oauth=';
    const values = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(name)) ?? [];
    if (!parsed.success || values.length !== 1 || values[0]?.slice(name.length) !== parsed.data.state) {
      throw new HttpError(400, 'Figma 授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new HttpError(400, 'Figma 授权已过期或校验失败，请重新连接。');
    }
    if (parsed.data.error) throw new HttpError(403, 'Figma 授权已取消。');
    if (!parsed.data.code) throw new HttpError(400, 'Figma 授权已过期或校验失败，请重新连接。');
    const token = await this.exchange({
      grant_type: 'authorization_code',
      code: parsed.data.code,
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
