import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { GmailPermission, GoogleConnections, GoogleService } from '../../../../packages/contracts/google.ts';
import { ConnectorCredentials } from '../connector-credentials.ts';
import { HttpError, required } from '../../errors.ts';
import { GoogleOAuth, googleCredential, googleScopes, grantsGmailSend } from './google-oauth.ts';
import type { GoogleOAuthConfig } from './google-oauth.ts';
import type { Store } from '../../storage/store.ts';
import type { MailSender } from '../../storage/mail-drafts.ts';

const account = z.object({ sub: z.string().min(1), email: z.email(), email_verified: z.literal(true) });
const servicesAvailable = ['gmail', 'calendar', 'gmailSend'] satisfies GoogleService[];
const gmailServices: GmailPermission[] = ['gmail', 'gmailSend'];
const reviewLifetime = 30 * 24 * 60 * 60;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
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
  readonly #mailEnabled: boolean;
  #generation = 0;
  #authorizationState: string | undefined;
  #protectUntil = 0;
  #revoking = false;
  #refresh: { encryptedCredential: string; promise: Promise<string> } | undefined;

  constructor(store: Store, dataDir: string, config?: GoogleOAuthConfig, mailEnabled = config !== undefined) {
    this.#store = store;
    this.#credentials = new ConnectorCredentials(dataDir);
    this.oauth = config ? new GoogleOAuth(config) : undefined;
    this.#mailEnabled = mailEnabled;
  }

  status(): GoogleConnections {
    const saved = this.#store.getGoogleConnection();
    const service = (name: GoogleService): GoogleConnections['gmail'] => {
      const state = saved?.services[name];
      if (!saved || !state) return { status: 'disconnected' };
      const message = !this.oauth ? googleOAuthNotConfigured : name === 'gmailSend' && !this.#mailEnabled
        ? '此实例未启用 Gmail 发信审批。' : state.message;
      return { status: message ? 'error' : 'connected', email: saved.email, checkedAt: state.checkedAt, message };
    };
    return { configured: this.oauth !== undefined, authorized: saved !== undefined, gmail: service('gmail'), calendar: service('calendar'),
      ...(this.#mailEnabled || saved?.services.gmailSend ? { gmailSend: service('gmailSend') } : {}),
      mailApprovalAvailable: this.#mailEnabled };
  }

  revision(service: GoogleService) { return this.#store.getGoogleConnection()?.services[service]?.revision ?? null; }

  protectsSendCredentials() {
    if (this.#protectUntil > Date.now()) return true;
    const saved = this.#store.getGoogleConnection();
    if (!saved) return false;
    if (saved.services.gmailSend) return true;
    try {
      const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      return credential.sendCapable === true || grantsGmailSend(credential.scopes);
    }
    catch { return true; }
  }

  canReviewMail(cookies: string | undefined) {
    if (!this.#mailEnabled) return false;
    const reviewer = this.#store.getGoogleConnection()?.services.gmailSend?.reviewer;
    const token = this.oauth?.reviewToken(cookies);
    return !!(reviewer && token && reviewer.expiresAt > Date.now()
      && timingSafeEqual(Buffer.from(reviewer.digest, 'hex'), Buffer.from(digest(token), 'hex')));
  }

  mailSender(): MailSender {
    const saved = this.#store.getGoogleConnection();
    if (!saved?.services.gmail && !saved?.services.gmailSend) throw new HttpError(409, '请先在设置中连接 Gmail。');
    return { from: saved.email, account: saved.subject, grant: this.#mailEnabled ? saved.services.gmailSend?.revision ?? null : null };
  }

  async mailToken(expected: MailSender): Promise<string> {
    const token = await this.#currentToken();
    const current = this.mailSender();
    if (!expected.grant || current.grant !== expected.grant || current.account !== expected.account || current.from !== expected.from) {
      throw new HttpError(409, 'Gmail 发信账号或授权已更改，请重新准备草稿。');
    }
    const saved = required(this.#store.getGoogleConnection());
    const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!googleScopes.gmailSend.every((scope) => credential.scopes.includes(scope))) throw new HttpError(403, '请重新授权 Gmail 发信。');
    return token;
  }

  beginAuthorization(selection: GoogleService | readonly GmailPermission[], chooseOnGoogle = false) {
    if (!this.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    const granularGmail = chooseOnGoogle && this.#mailEnabled;
    const selected: readonly GoogleService[] = granularGmail ? gmailServices : typeof selection === 'string' ? [selection] : selection;
    const sending = selected.includes('gmailSend');
    if (sending && !this.#mailEnabled) throw new HttpError(403, '此实例未启用 Gmail 发信。');
    if (this.#revoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    if (sending && !this.protectsSendCredentials() && this.#store.activeRuns().length) {
      throw new HttpError(409, '请先等待或停止正在执行的任务，再连接 Gmail 发信。');
    }
    const saved = this.#store.getGoogleConnection();
    const replaceGmail = granularGmail || typeof selection !== 'string';
    const enabled = servicesAvailable.filter((name) => saved?.services[name]);
    const requested = servicesAvailable.filter((name) => selected.includes(name) || (enabled.includes(name) && (!replaceGmail || name === 'calendar')));
    const authorization = this.oauth.begin(selected, replaceGmail, granularGmail, ++this.#generation, requested.flatMap((name) => googleScopes[name]),
      enabled.length ? saved?.email : undefined);
    this.#authorizationState = authorization.state;
    // Cover the consent window plus the bounded token exchange and account lookup.
    this.#protectUntil = sending ? Date.now() + 11 * 60_000 : 0;
    return authorization;
  }

  cancelAuthorization(state: string) {
    if (this.#authorizationState !== state) return;
    this.#generation += 1;
    this.#authorizationState = undefined;
    this.#protectUntil = 0;
    this.oauth?.cancel(state);
  }

  async completeAuthorization(query: unknown, cookies: string | undefined) {
    if (!this.oauth) throw new HttpError(503, googleOAuthNotConfigured);
    const oauth = this.oauth;
    const { token, services: requested, replaceGmail, granularGmail, generation } = await oauth.complete(query, cookies);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    // Resolve identity through Google's authenticated endpoint; never trust an unverified ID-token payload.
    const identity = await googleRequest('https://openidconnect.googleapis.com/v1/userinfo', token.access_token, account);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    const saved = this.#store.getGoogleConnection();
    const services = saved?.services ?? { gmail: null, calendar: null };
    const sameAccount = saved?.subject === identity.sub ? saved : undefined;
    if (!sameAccount && servicesAvailable.some((name) => services[name])) {
      throw new HttpError(409, '请使用已连接的 Google 账号，更换账号前请断开所有 Google 服务。');
    }
    const previous = sameAccount
      ? googleCredential.parse(JSON.parse(this.#credentials.decrypt(sameAccount.encryptedCredential))) : undefined;
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? [];
    const granted = (name: GoogleService) => googleScopes[name].every((scope) => scopes.includes(scope));
    const selected = granularGmail ? requested.filter(granted) : requested;
    if (selected.length === 0) throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');
    const sendCapable = grantsGmailSend(scopes) || previous?.sendCapable === true || grantsGmailSend(previous?.scopes ?? []);
    if (sendCapable && !this.protectsSendCredentials()) throw new HttpError(403, '请从 Gmail 权限设置中单独授权发信。');
    const disabled = replaceGmail ? gmailServices.filter((name) => !selected.includes(name) && services[name]) : [];
    for (const name of servicesAvailable) {
      if ((selected.includes(name) || (services[name] && !disabled.some((item) => item === name)))
        && !granted(name)) {
        throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');
      }
    }
    const refreshToken = token.refresh_token ?? (previous?.clientId === oauth.config.clientId ? previous.refreshToken : undefined);
    if (!refreshToken) throw new HttpError(401, 'Google 未返回离线访问凭据，请重新授权。');
    const credential = googleCredential.parse({ accessToken: token.access_token, refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000, scopes, clientId: oauth.config.clientId, sendCapable,
      refreshExpiresAt: token.refresh_token_expires_in ? Date.now() + token.refresh_token_expires_in * 1000
        : token.refresh_token ? null : previous?.refreshExpiresAt ?? null });
    const reviewToken = selected.includes('gmailSend') ? randomBytes(32).toString('base64url') : undefined;
    const updated = { ...services };
    const invalidated: GoogleService[] = [...disabled];
    for (const name of disabled) updated[name] = null;
    for (const name of selected) {
      const existing = services[name];
      const sameSend = name === 'gmailSend' && sameAccount?.email === identity.email && existing;
      updated[name] = { revision: sameSend ? existing.revision : randomUUID(), checkedAt: Date.now(), message: '',
        ...(name === 'gmailSend' && reviewToken ? { reviewer: { digest: digest(reviewToken), expiresAt: Date.now() + reviewLifetime * 1000 } } : {}) };
      if (!sameSend && name !== 'gmailSend') invalidated.push(name);
      if (name === 'gmailSend' && existing && !sameSend) invalidated.push(name);
    }
    this.#store.saveGoogleConnection({ subject: identity.sub, email: identity.email,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(credential)),
      services: updated }, invalidated);
    this.#authorizationState = undefined;
    this.#protectUntil = 0;
    return reviewToken ? oauth.reviewCookie(reviewToken, reviewLifetime) : undefined;
  }

  disable(...services: GoogleService[]): GoogleConnections {
    this.#generation += 1;
    this.#authorizationState = undefined;
    this.#protectUntil = 0;
    const saved = this.#store.getGoogleConnection();
    if (saved) {
      const remaining = { ...saved.services };
      for (const service of services) remaining[service] = null;
      this.#store.saveGoogleConnection({ ...saved, services: remaining }, services);
    }
    return this.status();
  }

  async disconnect(): Promise<GoogleConnections> {
    if (this.#revoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    this.disable('gmail', 'calendar', 'gmailSend');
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
    if (grantsGmailSend(scopes) && !this.protectsSendCredentials()) throw new HttpError(403, '请从 Gmail 权限设置中单独授权发信。');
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
    if (service === 'gmailSend') {
      await this.mailToken(this.mailSender());
      return this.status();
    }
    await this.read(service, (token) => service === 'gmail'
      ? googleRequest('https://gmail.googleapis.com/gmail/v1/users/me/profile', token, z.object({ emailAddress: z.email() })).then(() => undefined)
      : googleRequest('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', token, z.object({ items: z.unknown().array().optional() })).then(() => undefined));
    return this.status();
  }
}
