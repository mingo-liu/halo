import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { githubRead, githubToken } from '../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../packages/contracts/index.ts';
import { HttpError, required } from './errors.ts';
import type { Store } from './storage/store.ts';

const user = z.object({ login: z.string().min(1) });
const repository = z.object({ full_name: z.string(), description: z.string().nullable(), private: z.boolean(), html_url: z.url() });
const issue = z.object({ number: z.number().int(), title: z.string(), state: z.string(), html_url: z.url(), body: z.string().nullable().optional(), pull_request: z.unknown().optional() });
const sealed = z.object({ iv: z.string(), tag: z.string(), data: z.string() });

export class GitHubConnector {
  readonly #store: Store;
  readonly #keyPath: string;
  #generation = 0;

  constructor(store: Store, dataDir: string) {
    this.#store = store;
    this.#keyPath = join(dataDir, 'connector.key');
  }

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

  disconnect(): GitHubConnection {
    this.#generation += 1;
    this.#store.deleteGitHubConnection();
    return this.status();
  }

  async #withToken<T>(read: (token: string) => Promise<T>): Promise<T> {
    const saved = required(this.#store.getGitHubConnection(), '请先在设置中连接 GitHub。');
    try {
      const result = await read(this.#decrypt(saved.encryptedToken));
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
