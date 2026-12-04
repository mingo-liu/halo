import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { githubRead, githubToken } from '../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../packages/contracts/index.ts';
import { HttpError, required } from './errors.ts';
import type { Store } from './storage/store.ts';
import { GitHubOAuth, refreshableCredential } from './github-oauth.ts';
import type { GitHubOAuthConfig } from './github-oauth.ts';
import { GitHubRegistration, registeredGitHubApp } from './github-registration.ts';

const user = z.object({ login: z.string().min(1) });
const repository = z.object({ full_name: z.string(), description: z.string().nullable(), private: z.boolean(), html_url: z.url() });
const issue = z.object({ number: z.number().int(), title: z.string(), state: z.string(), html_url: z.url(), body: z.string().nullable().optional(), pull_request: z.unknown().optional() });
const sealed = z.object({ iv: z.string(), tag: z.string(), data: z.string() });

export class GitHubConnector {
  readonly #store: Store;
  readonly #keyPath: string;
  #oauth: GitHubOAuth | undefined;
  readonly registration: GitHubRegistration;
  #app: z.infer<typeof registeredGitHubApp> | undefined;
  #refresh: { encryptedToken: string; promise: Promise<string> } | undefined;
  #generation = 0;

  constructor(store: Store, dataDir: string, oauth?: GitHubOAuthConfig, origin = 'http://127.0.0.1:8788') {
    this.#store = store;
    this.#keyPath = join(dataDir, 'connector.key');
    const saved = !oauth ? store.getGitHubApp() : undefined;
    this.#app = saved ? registeredGitHubApp.parse(JSON.parse(this.#decrypt(saved))) : undefined;
    const configured = oauth ?? this.#app;
    this.#oauth = configured ? new GitHubOAuth(configured) : undefined;
    this.registration = new GitHubRegistration(configured ? new URL(configured.callbackUrl).origin : origin);
  }

  get oauth() { return this.#oauth; }

  status(): GitHubConnection {
    const saved = this.#store.getGitHubConnection();
    return saved ? { status: saved.message ? 'error' : 'connected', login: saved.login, checkedAt: saved.checkedAt, message: saved.message }
      : { status: 'disconnected' };
  }

  #key(create: boolean): Buffer {
    if (create && !existsSync(this.#keyPath)) writeFileSync(this.#keyPath, randomBytes(32), { flag: 'wx', mode: 0o600 });
    try {
      const key = readFileSync(this.#keyPath);
      if (key.length === 32) return key;
    } catch {}
    throw new HttpError(503, '无法读取连接密钥，请恢复 connector.key 或重新连接 GitHub。');
  }

  #encrypt(token: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key(true), iv);
    const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
  }

  #decrypt(value: string): string {
    const key = this.#key(false);
    try {
      const parsed = sealed.parse(JSON.parse(value));
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]).toString('utf8');
    } catch { throw new HttpError(503, '连接凭据无法解密，请重新连接 GitHub。'); }
  }

  async #request<T>(path: string, token: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    try {
      const response = await fetch(`https://api.github.com${path}`, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2026-03-10' },
        redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) throw new HttpError(401, 'GitHub 令牌无效或已过期，请重新连接。');
        if (response.status === 403 || response.status === 429) throw new HttpError(403, 'GitHub 拒绝访问或触发限流，请检查令牌权限并稍后重试。');
        if (response.status === 404) throw new HttpError(404, 'GitHub 仓库不存在，或当前令牌没有读取权限。');
        throw new HttpError(502, 'GitHub 暂时无法完成请求。');
      }
      const value: unknown = await response.json();
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new HttpError(502, 'GitHub 返回了无法识别的数据。');
      return parsed.data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (signal?.aborted) throw new HttpError(409, 'GitHub 读取已取消。');
      throw new HttpError(502, '无法连接 GitHub，请检查网络后重试。');
    }
  }

  async connect(input: unknown): Promise<GitHubConnection> {
    const { token } = githubToken.parse(input);
    const generation = ++this.#generation;
    const account = await this.#request('/user', token, user);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    this.#store.saveGitHubConnection({ login: account.login, encryptedToken: this.#encrypt(token), checkedAt: Date.now(), message: '' });
    return this.status();
  }

  beginAuthorization() {
    const generation = ++this.#generation;
    if (!this.oauth) return this.registration.begin(generation);
    if (this.#app && !this.#app.installed) return this.registration.install(this.#app.slug, generation);
    return { kind: 'oauth' as const, ...this.oauth.begin(generation) };
  }

  async completeRegistration(query: unknown, cookies: string | undefined) {
    const { app, generation } = await this.registration.complete(query, cookies);
    if (this.oauth || generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    this.#store.saveGitHubApp(this.#encrypt(JSON.stringify(app)));
    this.#app = app;
    this.#oauth = new GitHubOAuth(app);
    return this.registration.install(app.slug, generation);
  }

  completeInstallation(query: unknown, cookies: string | undefined) {
    const generation = this.registration.installed(query, cookies);
    if (!this.oauth || !this.#app || generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    const app = { ...this.#app, installed: true };
    this.#store.saveGitHubApp(this.#encrypt(JSON.stringify(app)));
    this.#app = app;
    return this.oauth.begin(generation);
  }

  async completeAuthorization(query: unknown, cookies: string | undefined): Promise<void> {
    if (!this.oauth) throw new HttpError(503, 'GitHub 网页授权尚未配置，请联系部署者。');
    const { credential, generation } = await this.oauth.complete(query, cookies);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    const token = typeof credential === 'string' ? credential : credential.accessToken;
    const account = await this.#request('/user', token, user);
    if (generation !== this.#generation) throw new HttpError(409, '连接操作已被新的操作取代。');
    this.#store.saveGitHubConnection({ login: account.login,
      encryptedToken: this.#encrypt(typeof credential === 'string' ? credential : JSON.stringify(credential)), checkedAt: Date.now(), message: '' });
  }

  disconnect(): GitHubConnection {
    this.#generation += 1;
    this.#store.deleteGitHubConnection();
    return this.status();
  }

  async #withToken<T>(read: (token: string) => Promise<T>): Promise<T> {
    let saved = required(this.#store.getGitHubConnection(), '请先在设置中连接 GitHub。');
    try {
      const encryptedToken = await this.#currentToken(saved.encryptedToken);
      saved = { ...saved, encryptedToken };
      if (this.#store.getGitHubConnection()?.encryptedToken !== encryptedToken) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
      const decrypted = this.#decrypt(encryptedToken);
      const token = decrypted.startsWith('{') ? refreshableCredential.parse(JSON.parse(decrypted)).accessToken : decrypted;
      const result = await read(token);
      if (this.#store.getGitHubConnection()?.encryptedToken !== saved.encryptedToken) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
      this.#store.saveGitHubConnection({ ...saved, checkedAt: Date.now(), message: '' });
      return result;
    } catch (error) {
      if (this.#store.getGitHubConnection()?.encryptedToken === saved.encryptedToken) {
        this.#store.saveGitHubConnection({ ...saved, checkedAt: Date.now(), message: error instanceof HttpError ? error.message : 'GitHub 读取失败。' });
      }
      throw error;
    }
  }

  async #currentToken(encryptedToken: string): Promise<string> {
    const decrypted = this.#decrypt(encryptedToken);
    if (!decrypted.startsWith('{')) return encryptedToken;
    const credential = refreshableCredential.parse(JSON.parse(decrypted));
    if (credential.expiresAt > Date.now() + 60_000) return encryptedToken;
    if (this.#refresh?.encryptedToken === encryptedToken) return this.#refresh.promise;
    const promise = this.#refreshToken(encryptedToken, credential);
    this.#refresh = { encryptedToken, promise };
    try { return await promise; }
    finally { if (this.#refresh?.promise === promise) this.#refresh = undefined; }
  }

  async #refreshToken(encryptedToken: string, credential: z.infer<typeof refreshableCredential>): Promise<string> {
    if (!this.oauth || credential.refreshExpiresAt <= Date.now()) throw new HttpError(401, 'GitHub 授权已过期，请重新连接。');
    const next = await this.oauth.exchange({ grant_type: 'refresh_token', refresh_token: credential.refreshToken });
    const saved = this.#store.getGitHubConnection();
    if (saved?.encryptedToken !== encryptedToken) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
    const encrypted = this.#encrypt(typeof next === 'string' ? next : JSON.stringify(next));
    this.#store.saveGitHubConnection({ ...saved, encryptedToken: encrypted, checkedAt: Date.now(), message: '' });
    return encrypted;
  }

  async check(): Promise<GitHubConnection> {
    await this.#withToken((token) => this.#request('/user', token, user));
    return this.status();
  }

  async read(input: unknown, signal?: AbortSignal) {
    const args = githubRead.parse(input);
    return this.#withToken(async (token) => {
      if (args.resource === 'repositories') {
        const items = await this.#request(`/user/repos?sort=updated&per_page=30&page=${args.page}`, token, repository.array(), signal);
        return { resource: args.resource, items, page: args.page, nextPage: items.length === 30 ? args.page + 1 : null };
      }
      const all = await this.#request(`/repos/${encodeURIComponent(args.owner)}/${encodeURIComponent(args.repository)}/issues?state=all&per_page=30&page=${args.page}`, token, issue.array(), signal);
      const items = all.filter((item) => item.pull_request === undefined).map(({ pull_request: _pull, ...item }) => ({ ...item, body: item.body?.slice(0, 8000) ?? '', truncated: (item.body?.length ?? 0) > 8000 }));
      return { resource: args.resource, items, page: args.page, nextPage: all.length === 30 ? args.page + 1 : null };
    });
  }
}
