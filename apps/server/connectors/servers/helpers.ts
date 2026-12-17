import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { HttpError } from '../../errors.ts';

export type TokenExecutor = <T>(serviceId: string, action: (token: string) => Promise<T>) => Promise<T>;

export async function githubApiRequest<T>(path: string, token: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  try {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2026-03-10' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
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

export async function googleApiRequest<T>(url: string, token: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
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

export async function figmaApiRequest<T>(
  path: string,
  token: string,
  schema: z.ZodType<T>,
  options: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  try {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    };
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(`https://api.figma.com${path}`, init);
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new HttpError(401, 'Figma 授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, 'Figma 拒绝访问，请检查账号权限或授权范围。');
      if (response.status === 404) throw new HttpError(404, '找不到指定的 Figma 文件、节点或评论，或当前账号没有访问权限。');
      if (response.status === 429) throw new HttpError(429, 'Figma 请求过于频繁，请稍后重试。');
      if (response.status === 400) throw new HttpError(400, 'Figma 请求参数无效，请检查文件或节点信息。');
      throw new HttpError(502, 'Figma 暂时无法完成请求。');
    }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) throw new HttpError(502, 'Figma 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (options.signal?.aborted) throw new HttpError(409, 'Figma 请求已取消。');
    throw new HttpError(502, '无法连接 Figma，请检查网络后重试。');
  }
}

export async function runMcpHandler(action: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const data = await action();
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    if (error instanceof HttpError) {
      return {
        isError: true,
        content: [{ type: 'text', text: error.message }],
        _meta: { haloStatusCode: error.statusCode },
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof Error ? error.message : '连接器工具调用失败。' }],
      _meta: { haloStatusCode: 502 },
    };
  }
}
