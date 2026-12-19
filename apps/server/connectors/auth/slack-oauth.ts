import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

export const slackCallbackPath = '/api/connectors/slack/oauth/callback';

export const slackUserScopes = [
  'channels:read',
  'groups:read',
  'im:read',
  'mpim:read',
  'channels:history',
  'groups:history',
  'im:history',
  'mpim:history',
  'search:read',
  'chat:write',
  'users:read',
] as const;

export const slackOAuthConfig = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  callbackUrl: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash
      && url.pathname === slackCallbackPath
      && url.protocol === 'https:';
  }, 'Slack OAuth callback must use HTTPS (set HALO_ORIGIN=https://...) and the Halo callback path.'),
});
export type SlackOAuthConfig = z.infer<typeof slackOAuthConfig>;

export const slackCredential = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().nullable(),
  scopes: z.string().array(),
  clientId: z.string().min(1),
  teamId: z.string().min(1),
  userId: z.string().min(1),
});
export type SlackCredential = z.infer<typeof slackCredential>;

const slackErrorEnvelope = z.object({
  ok: z.literal(false),
  error: z.string().optional(),
});

const authedUserToken = z.union([
  z.object({
    id: z.string().min(1),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    expires_in: z.number().int().positive(),
    scope: z.string().optional(),
  }),
  z.object({
    id: z.string().min(1),
    access_token: z.string().min(1),
    refresh_token: z.undefined().optional(),
    expires_in: z.undefined().optional(),
    scope: z.string().optional(),
  }),
]);

const codeExchangeResponse = z.object({
  ok: z.literal(true),
  authed_user: authedUserToken,
  team: z.object({
    id: z.string().min(1),
    name: z.string().optional(),
  }),
});

const refreshResponse = z.union([
  z.object({
    ok: z.literal(true),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().int().positive(),
    scope: z.string().optional(),
  }),
  z.object({
    ok: z.literal(true),
    authed_user: z.object({
      access_token: z.string().min(1),
      refresh_token: z.string().min(1).optional(),
      expires_in: z.number().int().positive(),
      scope: z.string().optional(),
    }),
  }),
]);

const callback = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4000).optional(),
  error: z.string().max(100).optional(),
});

const lifetime = 10 * 60_000;
type Pending = { generation: number; expiresAt: number };

function parseSlackScopes(raw: string | undefined): string[] {
  return raw ? raw.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean) : [];
}

function throwOAuthError(errorCode: string | undefined): never {
  if (errorCode && ['invalid_refresh_token', 'token_revoked', 'token_expired', 'invalid_auth', 'account_inactive'].includes(errorCode)) {
    throw new HttpError(401, 'Slack 授权已失效，请重新连接。');
  }
  if (errorCode === 'ratelimited') {
    throw new HttpError(429, 'Slack 请求过于频繁，请稍后重试。');
  }
  throw new HttpError(502, 'Slack 授权失败，请重新连接。');
}

export class SlackOAuth {
  readonly config: SlackOAuthConfig;
  readonly #pending = new Map<string, Pending>();

  constructor(config: SlackOAuthConfig) {
    this.config = config;
  }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_slack_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  begin(generation: number) {
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, 'Slack 授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    this.#pending.set(state, { generation, expiresAt: Date.now() + lifetime });
    const url = new URL('https://slack.com/oauth/v2/authorize');
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.callbackUrl,
      state,
      user_scope: slackUserScopes.join(','),
    }).toString();
    return { url: url.href, cookie: this.cookie(state) };
  }

  async complete(query: unknown, cookies: string | undefined) {
    const parsed = callback.safeParse(query);
    const name = this.config.callbackUrl.startsWith('https:') ? '__Host-halo_slack_oauth=' : 'halo_slack_oauth=';
    const values = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(name)) ?? [];
    if (!parsed.success || values.length !== 1 || values[0]?.slice(name.length) !== parsed.data.state) {
      throw new HttpError(400, 'Slack 授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.expiresAt <= Date.now()) {
      throw new HttpError(400, 'Slack 授权已过期或校验失败，请重新连接。');
    }
    if (parsed.data.error) throw new HttpError(403, 'Slack 授权已取消。');
    if (!parsed.data.code) throw new HttpError(400, 'Slack 授权已过期或校验失败，请重新连接。');
    const exchange = await this.exchangeCode(parsed.data.code);
    return { ...exchange, generation: pending.generation };
  }

  async exchangeCode(code: string): Promise<{ credential: SlackCredential; teamName?: string }> {
    const value = await this.#postAccess({
      code,
      redirect_uri: this.config.callbackUrl,
    });
    const parsed = codeExchangeResponse.safeParse(value);
    if (!parsed.success) throw new HttpError(502, 'Slack 返回了无法识别的授权数据。');
    const { authed_user: user, team } = parsed.data;
    const credential = slackCredential.parse({
      accessToken: user.access_token,
      ...(user.refresh_token ? { refreshToken: user.refresh_token } : {}),
      expiresAt: user.expires_in !== undefined ? Date.now() + user.expires_in * 1000 : null,
      scopes: parseSlackScopes(user.scope),
      clientId: this.config.clientId,
      teamId: team.id,
      userId: user.id,
    });
    return { credential, ...(team.name ? { teamName: team.name } : {}) };
  }

  async refresh(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt: number;
    scopes?: string[];
  }> {
    const value = await this.#postAccess({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    const parsed = refreshResponse.safeParse(value);
    if (!parsed.success) throw new HttpError(502, 'Slack 返回了无法识别的授权数据。');
    const data = 'authed_user' in parsed.data ? parsed.data.authed_user : parsed.data;
    return {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      expiresAt: Date.now() + data.expires_in * 1000,
      ...(data.scope !== undefined ? { scopes: parseSlackScopes(data.scope) } : {}),
    };
  }

  async #postAccess(parameters: Record<string, string>): Promise<unknown> {
    try {
      const response = await fetch('https://slack.com/api/oauth.v2.access', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          ...parameters,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) throw new HttpError(401, 'Slack 授权已失效，请重新连接。');
        if (response.status === 429) throw new HttpError(429, 'Slack 请求过于频繁，请稍后重试。');
        throw new HttpError(502, 'Slack 授权失败，请重新连接。');
      }
      const value: unknown = await readBoundedJson(response, oauthMaxBytes);
      const err = slackErrorEnvelope.safeParse(value);
      if (err.success) throwOAuthError(err.data.error);
      return value;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, '无法连接 Slack，请检查网络后重试。');
    }
  }
}
