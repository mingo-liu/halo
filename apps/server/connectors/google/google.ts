import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { GoogleConnections, GoogleService } from '../../../../packages/contracts/google.ts';
import { ConnectorCredentials } from '../connector-credentials.ts';
import { HttpError, required } from '../../errors.ts';
import { GoogleOAuth, googleCredential, googleScopes } from './google-oauth.ts';
import type { GoogleOAuthConfig } from './google-oauth.ts';
import type { Store } from '../../storage/store.ts';

const account = z.object({ sub: z.string().min(1), email: z.email(), email_verified: z.literal(true) });
export const googleOAuthNotConfigured = 'Google 连接尚未配置 OAuth 客户端。';

export async function googleRequest<T>(url: string, token: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000) });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new HttpError(401, 'Google 授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, 'Google 拒绝访问，请检查授权范围、API 配置或配额。');
      if (response.status === 429) throw new HttpError(429, 'Google 请求过于频繁，请稍后重试。');
      if (response.status === 404) throw new HttpError(404, '找不到邮件或日历，或当前账号没有读取权限。');
      if (response.status === 400) throw new HttpError(400, 'Google 查询参数或分页标记无效，请重新查询。');
      throw new HttpError(502, 'Google 暂时无法完成请求。');
    }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new HttpError(502, 'Google 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) throw new HttpError(409, 'Google 读取已取消。');
    throw new HttpError(502, '无法连接 Google，请检查网络后重试。');
  }
}

export class GoogleConnector {
  readonly #store: Store;
  readonly #credentials: ConnectorCredentials;
  readonly oauth: GoogleOAuth | undefined;
  #generation = 0;
  #authorizationState: string | undefined;
  #revoking = false;
  #refresh: { encryptedCredential: string; promise: Promise<string> } | undefined;

  constructor(store: Store, dataDir: string, config?: GoogleOAuthConfig) {
    this.#store = store;
    this.#credentials = new ConnectorCredentials(dataDir);
    this.oauth = config ? new GoogleOAuth(config) : undefined;
  }

  status(): GoogleConnections {
    const saved = this.#store.getGoogleConnection();
    const service = (name: GoogleService): GoogleConnections['gmail'] => {
      const state = saved?.services[name];
      if (!saved || !state) return { status: 'disconnected' };
      const message = !this.oauth ? googleOAuthNotConfigured : state.message;
      return { status: message ? 'error' : 'connected', email: saved.email, checkedAt: state.checkedAt, message };
    };
    return { configured: this.oauth !== undefined, authorized: saved !== undefined, gmail: service('gmail'), calendar: service('calendar') };
  }

  revision(service: GoogleService) { return this.#store.getGoogleConnection()?.services[service]?.revision ?? null; }

  beginAuthorization(service: GoogleService) {
    if (!this.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    if (this.#revoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    const saved = this.#store.getGoogleConnection();
    const enabled = (['gmail', 'calendar'] satisfies GoogleService[]).flatMap((name) => saved?.services[name] ? googleScopes[name] : []);
    const authorization = this.oauth.begin(service, ++this.#generation, [...enabled, ...googleScopes[service]], enabled.length ? saved?.email : undefined);
    this.#authorizationState = authorization.state;
    return authorization;
  }

  cancelAuthorization(state: string) {
    if (this.#authorizationState !== state) return;
    this.#generation += 1;
    this.#authorizationState = undefined;
    this.oauth?.cancel(state);
  }

  async completeAuthorization(query: unknown, cookies: string | undefined) {
    if (!this.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    const { token, service, generation } = await this.oauth.complete(query, cookies);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    // Resolve identity through Google's authenticated endpoint; never trust an unverified ID-token payload.
    const identity = await googleRequest('https://openidconnect.googleapis.com/v1/userinfo', token.access_token, account);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    const saved = this.#store.getGoogleConnection();
    const services = saved?.services ?? { gmail: null, calendar: null };
    const sameAccount = saved?.subject === identity.sub ? saved : undefined;
    if (!sameAccount && (services.gmail || services.calendar)) {
      throw new HttpError(409, '请使用已连接的 Google 账号，更换账号前请断开两项 Google 服务。');
    }
    const previous = sameAccount && !token.refresh_token
      ? googleCredential.parse(JSON.parse(this.#credentials.decrypt(sameAccount.encryptedCredential))) : undefined;
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? [];
    for (const name of ['gmail', 'calendar'] satisfies GoogleService[]) {
      if ((name === service || services[name]) && !googleScopes[name].every((scope) => scopes.includes(scope))) {
        throw new HttpError(403, 'Google 未授予所需读取权限，请重新连接并允许所选服务。');
      }
    }
    const refreshToken = token.refresh_token ?? (previous?.clientId === this.oauth.config.clientId ? previous.refreshToken : undefined);
    if (!refreshToken) throw new HttpError(401, 'Google 未返回离线访问凭据，请重新授权。');
    const credential = googleCredential.parse({ accessToken: token.access_token, refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000, scopes, clientId: this.oauth.config.clientId,
      refreshExpiresAt: token.refresh_token_expires_in ? Date.now() + token.refresh_token_expires_in * 1000
        : token.refresh_token ? null : previous?.refreshExpiresAt ?? null });
    this.#store.saveGoogleConnection({ subject: identity.sub, email: identity.email,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(credential)),
      services: { ...services, [service]: { revision: randomUUID(), checkedAt: Date.now(), message: '' } } }, service);
    return service;
  }

  disable(service: GoogleService): GoogleConnections {
    this.#generation += 1;
    const saved = this.#store.getGoogleConnection();
    if (saved) this.#store.saveGoogleConnection({ ...saved, services: { ...saved.services, [service]: null } }, service);
    return this.status();
  }

  async disconnect(): Promise<GoogleConnections> {
    if (this.#revoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    this.disable('gmail');
    this.disable('calendar');
    const saved = this.#store.getGoogleConnection();
    if (!saved) return this.status();
    this.#revoking = true;
    try {
      const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      const response = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: credential.refreshToken }), redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      const alreadyRevoked = response.status === 400 && z.object({ error: z.literal('invalid_token') }).safeParse(await response.json()).success;
      if (response.status !== 400) await response.body?.cancel();
      if (!response.ok && !alreadyRevoked) throw new Error('Revocation failed');
      this.#store.deleteGoogleConnection();
      return this.status();
    } catch {
      throw new HttpError(502, 'Google 授权撤销失败，服务已停用，请重试或在 Google 账号设置中撤销。');
    } finally { this.#revoking = false; }
  }

  async #currentToken(): Promise<string> {
    const saved = required(this.#store.getGoogleConnection(), '请先在设置中连接 Google 服务。');
    const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!this.oauth || credential.clientId !== this.oauth.config.clientId) throw new HttpError(401, 'Google 授权配置已更改，请重新连接。');
    if (credential.expiresAt > Date.now() + 60_000) return credential.accessToken;
    if (this.#refresh?.encryptedCredential === saved.encryptedCredential) return this.#refresh.promise;
    const promise = this.#refreshToken(saved.encryptedCredential, credential);
    this.#refresh = { encryptedCredential: saved.encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#refresh?.promise === promise) this.#refresh = undefined; }
  }

  async #refreshToken(encryptedCredential: string, credential: z.infer<typeof googleCredential>): Promise<string> {
    if (!this.oauth || (credential.refreshExpiresAt !== null && credential.refreshExpiresAt <= Date.now())) throw new HttpError(401, 'Google 授权已失效，请重新连接。');
    const token = await this.oauth.exchange({ grant_type: 'refresh_token', refresh_token: credential.refreshToken });
    const saved = this.#store.getGoogleConnection();
    if (!saved || saved.encryptedCredential !== encryptedCredential) throw new HttpError(409, 'Google 连接已更改，请重试。');
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? credential.scopes;
    const next = { ...credential, accessToken: token.access_token, refreshToken: token.refresh_token ?? credential.refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000, scopes,
      refreshExpiresAt: token.refresh_token_expires_in ? Date.now() + token.refresh_token_expires_in * 1000 : credential.refreshExpiresAt };
    this.#store.saveGoogleConnection({ ...saved, encryptedCredential: this.#credentials.encrypt(JSON.stringify(next)) });
    return next.accessToken;
  }

  async read<T>(service: GoogleService, action: (token: string) => Promise<T>): Promise<T> {
    const revision = this.revision(service);
    if (!revision) throw new HttpError(409, '请先在设置中连接所需 Google 服务。');
    const update = (message: string) => {
      const saved = this.#store.getGoogleConnection();
      const state = saved?.services[service];
      if (saved && state?.revision === revision) this.#store.saveGoogleConnection({ ...saved,
        services: { ...saved.services, [service]: { ...state, message, checkedAt: Date.now() } } });
    };
    try {
      const token = await this.#currentToken();
      if (this.revision(service) !== revision) throw new HttpError(409, 'Google 连接已更改，请重试。');
      const saved = required(this.#store.getGoogleConnection());
      const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      if (!googleScopes[service].every((scope) => credential.scopes.includes(scope))) throw new HttpError(403, 'Google 未授予所需读取权限，请重新连接并允许所选服务。');
      const result = await action(token);
      if (this.revision(service) !== revision) throw new HttpError(409, 'Google 连接已更改，请重试。');
      update('');
      return result;
    } catch (error) {
      update(error instanceof HttpError ? error.message : 'Google 读取失败。');
      throw error;
    }
  }

  async check(service: GoogleService): Promise<GoogleConnections> {
    await this.read(service, (token) => service === 'gmail'
      ? googleRequest('https://gmail.googleapis.com/gmail/v1/users/me/profile', token, z.object({ emailAddress: z.email() })).then(() => undefined)
      : googleRequest('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', token, z.object({ items: z.unknown().array().optional() })).then(() => undefined));
    return this.status();
  }
}
