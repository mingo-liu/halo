import { oauthMaxBytes, readBoundedJson } from '../bounded-json.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { GoogleService } from '../../../../packages/contracts/google.ts';
import { HttpError } from '../../errors.ts';

export const googleCallbackPath = '/api/connectors/google/oauth/callback';
export const googleOAuthConfig = z.object({
  clientId: z.string().min(1), clientSecret: z.string().min(1),
  callbackUrl: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === googleCallbackPath
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  }, 'Google callback must use HTTPS or loopback HTTP and the Halo callback path.'),
});
export type GoogleOAuthConfig = z.infer<typeof googleOAuthConfig>;
export const googleScopes = {
  gmail: ['https://www.googleapis.com/auth/gmail.readonly'],
  gmailSend: ['https://www.googleapis.com/auth/gmail.send'],
  calendar: ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.readonly'],
  drive: ['https://www.googleapis.com/auth/drive'],
  docs: ['https://www.googleapis.com/auth/documents'],
  sheets: ['https://www.googleapis.com/auth/spreadsheets'],
} satisfies Record<GoogleService, string[]>;
const sendScopes = new Set([...googleScopes.gmailSend, 'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/']);
export function grantsGmailSend(scopes: string[]) { return scopes.some((scope) => sendScopes.has(scope)); }
export const googleCredential = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresAt: z.number(),
  refreshExpiresAt: z.number().nullable(), scopes: z.string().array(), clientId: z.string().min(1),
  sendCapable: z.boolean().optional(),
});
const tokenResponse = z.object({
  access_token: z.string().min(1), expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1).optional(), refresh_token_expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(), token_type: z.literal('Bearer'),
});
const callback = z.object({ state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code: z.string().min(1).max(4000).optional(), error: z.string().max(100).optional() });
const lifetime = 10 * 60_000;
type Pending = { services: readonly GoogleService[]; replaceGmail: boolean; granularGmail: boolean; verifier: string; generation: number; expiresAt: number };

export class GoogleOAuth {
  readonly config: GoogleOAuthConfig;
  readonly #pending = new Map<string, Pending>();
  constructor(config: GoogleOAuthConfig) { this.config = config; }

  cookie(state: string, maxAge = lifetime / 1000): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${secure ? '__Host-' : ''}halo_google_oauth=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  #reviewCookieName() { return this.config.callbackUrl.startsWith('https:') ? '__Host-halo_mail_reviewer' : 'halo_mail_reviewer'; }

  reviewCookie(token: string, maxAge: number): string {
    const secure = this.config.callbackUrl.startsWith('https:');
    return `${this.#reviewCookieName()}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  reviewToken(cookies: string | undefined) {
    const prefix = this.#reviewCookieName() + '=';
    const matches = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix)) ?? [];
    const value = matches.length === 1 ? matches[0]?.slice(prefix.length) : undefined;
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  begin(services: readonly GoogleService[], replaceGmail: boolean, granularGmail: boolean, generation: number, scopes: string[], email?: string) {
    for (const [key, value] of this.#pending) if (value.expiresAt <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, 'Google 授权请求过多，请稍后重试。');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    this.#pending.set(state, { services, replaceGmail, granularGmail, generation, verifier, expiresAt: Date.now() + lifetime });
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({ client_id: this.config.clientId, redirect_uri: this.config.callbackUrl,
      response_type: 'code', access_type: 'offline', include_granted_scopes: scopes.includes(googleScopes.gmailSend[0] ?? '') ? 'true' : 'false', prompt: 'select_account consent',
      scope: [...new Set(['openid', 'email', ...scopes])].join(' '), state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(granularGmail ? { enable_granular_consent: 'true' } : {}),
      ...(email ? { login_hint: email } : {}),
    }).toString();
    return { url: url.href, state, cookie: this.cookie(state) };
  }

  cancel(state: string) { this.#pending.delete(state); }

  async complete(query: unknown, cookies: string | undefined) {
    const parsed = callback.safeParse(query);
    const name = this.config.callbackUrl.startsWith('https:') ? '__Host-halo_google_oauth=' : 'halo_google_oauth=';
    const values = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(name)) ?? [];
    if (!parsed.success || values.length !== 1 || values[0]?.slice(name.length) !== parsed.data.state) {
      throw new HttpError(400, 'Google 授权已过期或校验失败，请重新连接。');
    }
    const pending = this.#pending.get(parsed.data.state);
    this.#pending.delete(parsed.data.state);
    if (!pending || pending.expiresAt <= Date.now()) throw new HttpError(400, 'Google 授权已过期或校验失败，请重新连接。');
    if (parsed.data.error) throw new HttpError(403, 'Google 授权已取消。');
    if (!parsed.data.code) throw new HttpError(400, 'Google 授权已过期或校验失败，请重新连接。');
    const token = await this.exchange({ grant_type: 'authorization_code', code: parsed.data.code,
      redirect_uri: this.config.callbackUrl, code_verifier: pending.verifier });
    return { token, services: pending.services, replaceGmail: pending.replaceGmail, granularGmail: pending.granularGmail, generation: pending.generation };
  }

  async exchange(parameters: Record<string, string>) {
    try {
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...parameters }),
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 401 || response.status === 429) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401) throw new HttpError(401, 'Google 授权已失效，请重新连接。');
        throw new HttpError(429, 'Google 请求过于频繁，请稍后重试。');
      }
      const value: unknown = await readBoundedJson(response, oauthMaxBytes);
      if (!response.ok) {
        const error = z.object({ error: z.string() }).safeParse(value);
        if (error.success && error.data.error === 'invalid_grant') throw new HttpError(401, 'Google 授权已失效，请重新连接。');
        throw new HttpError(502, 'Google 授权失败，请重新连接。');
      }
      const parsed = tokenResponse.safeParse(value);
      if (!parsed.success) throw new HttpError(502, 'Google 返回了无法识别的授权数据。');
      return parsed.data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, '无法连接 Google，请检查网络后重试。');
    }
  }
}
