import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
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

const slackApiEnvelope = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
});

function mapSlackApiError(errorCode: string | undefined): HttpError {
  switch (errorCode) {
    case 'invalid_auth':
    case 'token_revoked':
    case 'token_expired':
    case 'not_authed':
    case 'account_inactive':
      return new HttpError(401, 'Slack 授权已失效，请重新连接。');
    case 'missing_scope':
    case 'not_in_channel':
    case 'is_archived':
    case 'restricted_action':
    case 'cant_post_general':
    case 'ekm_access_denied':
      return new HttpError(403, 'Slack 拒绝访问，请检查授权范围或频道权限。');
    case 'channel_not_found':
    case 'thread_not_found':
    case 'message_not_found':
    case 'user_not_found':
      return new HttpError(404, '找不到指定的 Slack 频道或消息。');
    case 'ratelimited':
      return new HttpError(429, 'Slack 请求过于频繁，请稍后重试。');
    case 'invalid_arguments':
    case 'invalid_cursor':
    case 'msg_too_long':
    case 'no_text':
      return new HttpError(400, 'Slack 请求参数无效，请检查后重试。');
    default:
      return new HttpError(502, 'Slack 暂时无法完成请求。');
  }
}

export async function slackApiRequest<T>(
  apiMethod: string,
  token: string,
  schema: z.ZodType<T>,
  options: {
    method?: 'GET' | 'POST';
    params?: Record<string, string>;
    body?: Record<string, unknown>;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const httpMethod = options.method ?? 'GET';
  const url = new URL(`https://slack.com/api/${apiMethod}`);
  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      url.searchParams.set(key, value);
    }
  }
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${token}`,
  };
  let body: string | undefined;
  if (httpMethod === 'POST' && options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  try {
    const response = await fetch(url.href, {
      method: httpMethod,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new HttpError(401, 'Slack 授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, 'Slack 拒绝访问，请检查授权范围或频道权限。');
      if (response.status === 404) throw new HttpError(404, '找不到指定的 Slack 频道或消息。');
      if (response.status === 429) throw new HttpError(429, 'Slack 请求过于频繁，请稍后重试。');
      throw new HttpError(502, 'Slack 暂时无法完成请求。');
    }
    const value: unknown = await response.json();
    const envelope = slackApiEnvelope.safeParse(value);
    if (!envelope.success) throw new HttpError(502, 'Slack 返回了无法识别的数据。');
    if (!envelope.data.ok) throw mapSlackApiError(envelope.data.error);
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new HttpError(502, 'Slack 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (options.signal?.aborted) throw new HttpError(409, 'Slack 操作已取消。');
    throw new HttpError(502, '无法连接 Slack，请检查网络后重试。');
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
