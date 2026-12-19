import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

export const feishuCallbackPath = '/api/connectors/feishu/oauth/callback';

export const feishuOAuthConfig = z.object({
  appId: z.string().min(1),
  appSecret: z.string().min(1),
  callbackUrl: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === feishuCallbackPath
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  }, 'Feishu callback must use HTTPS or loopback HTTP and the Halo callback path.'),
});
export type FeishuOAuthConfig = z.infer<typeof feishuOAuthConfig>;

export const feishuScopes = [
  'offline_access',
  'contact:user.base:readonly',
  'drive:drive:readonly',
  'docx:document:readonly',
  'wiki:wiki:readonly',
  'im:chat:readonly',
  'im:message:readonly',
  'im:message.p2p_msg:get_as_user',
  'im:message.group_msg:get_as_user',
  'im:message',
  'im:message.send_as_user',
] as const;

export const feishuCredential = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
  refreshExpiresAt: z.number().nullable(),
  scopes: z.string().array(),
  appId: z.string().min(1),
});
export type FeishuCredential = z.infer<typeof feishuCredential>;

const tokenEnvelope = z.object({
  code: z.number().int(),
  error: z.string().optional(),
  data: z.unknown().optional(),
});

const tokenPayload = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().int().positive().optional(),
  refresh_expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(),
});

export type FeishuTokenResponse = {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
  refreshExpiresIn?: number;
  scope?: string;
};

const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4000).optional(),
  error: z.string().max(100).optional(),
});

const authErrorCodes = new Set([20003, 20004, 20005, 20026, 20037, 20064, 20071, 99991663, 99991664, 99991668, 99991677]);
const lifetime = 10 * 60_000;
type Pending = { verifier: string; generation: number; expiresAt: number };

export class FeishuOAuth {
  readonly config: FeishuOAuthConfig;
  readonly #pending = new Map<string, Pending>();

  constructor(config: FeishuOAuthConfig) {
    this.config = config;
  }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_feishu_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  begin(generation: number) {
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, '飞书授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.#pending.set(state, { verifier, generation, expiresAt: Date.now() + lifetime });
    const url = new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');
    url.search = new URLSearchParams({
      client_id: this.config.appId,
      redirect_uri: this.config.callbackUrl,
      response_type: 'code',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope: feishuScopes.join(' '),
    }).toString();
    return { url: url.href, cookie: this.cookie(state) };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const parsed = callback.safeParse(query);
    const name = this.config.callbackUrl.startsWith('https:') ? '__Host-halo_feishu_oauth=' : 'halo_feishu_oauth=';
    const values = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(name)) ?? [];
    if (!parsed.success || values.length !== 1 || values[0]?.slice(name.length) !== parsed.data.state) {
      throw new HttpError(400, '飞书授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.expiresAt <= Date.now()) throw new HttpError(400, '飞书授权已过期或校验失败，请重新连接。');
    if (parsed.data.error) throw new HttpError(403, '飞书授权已取消。');
    if (!parsed.data.code) throw new HttpError(400, '飞书授权已过期或校验失败，请重新连接。');
    const token = await this.exchange({
      grant_type: 'authorization_code',
      code: parsed.data.code,
      redirect_uri: this.config.callbackUrl,
      code_verifier: pending.verifier,
    });
    return { token, generation: pending.generation };
  }

  async exchange(parameters: Record<string, string>): Promise<FeishuTokenResponse> {
    try {
      const response = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ client_id: this.config.appId, client_secret: this.config.appSecret, ...parameters }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      let value: unknown;
      try {
        value = await readBoundedJson(response, oauthMaxBytes);
      } catch {
        if (response.status === 401) throw new HttpError(401, '飞书授权已失效，请重新连接。');
        if (response.status === 429) throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
        throw new HttpError(502, '飞书授权失败，请重新连接。');
      }
      const envelope = tokenEnvelope.safeParse(value);
      if (response.status === 429 || (envelope.success && envelope.data.code === 99991400)) {
        throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
      }
      if (!response.ok || !envelope.success || envelope.data.code !== 0) {
        if (response.status === 401
          || (envelope.success && (envelope.data.error === 'invalid_grant' || authErrorCodes.has(envelope.data.code)))) {
          throw new HttpError(401, '飞书授权已失效，请重新连接。');
        }
        throw new HttpError(502, '飞书授权失败，请重新连接。');
      }
      const direct = tokenPayload.safeParse(value);
      const nested = !direct.success && envelope.data.data !== undefined ? tokenPayload.safeParse(envelope.data.data) : undefined;
      const parsed = direct.success ? direct : nested;
      if (!parsed?.success) throw new HttpError(502, '飞书返回了无法识别的授权数据。');
      return {
        accessToken: parsed.data.access_token,
        expiresIn: parsed.data.expires_in,
        ...(parsed.data.refresh_token ? { refreshToken: parsed.data.refresh_token } : {}),
        ...(parsed.data.refresh_token_expires_in ?? parsed.data.refresh_expires_in
          ? { refreshExpiresIn: parsed.data.refresh_token_expires_in ?? parsed.data.refresh_expires_in }
          : {}),
        ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, '无法连接飞书，请检查网络后重试。');
    }
  }
}
