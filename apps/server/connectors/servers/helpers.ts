import { readBoundedJson } from '../bounded-json.ts';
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
    const value: unknown = await readBoundedJson(response);
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new HttpError(502, 'GitHub 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) throw new HttpError(409, 'GitHub 读取已取消。');
    throw new HttpError(502, '无法连接 GitHub，请检查网络后重试。');
  }
}

export type GoogleRequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
  body?: unknown;
  rawBody?: string;
  contentType?: string;
  signal?: AbortSignal;
};

function googleErrorForStatus(status: number): HttpError {
  if (status === 401) return new HttpError(401, 'Google 授权已失效，请重新连接。');
  if (status === 403) return new HttpError(403, 'Google 拒绝访问，请检查授权范围、API 配置或配额。');
  if (status === 429) return new HttpError(429, 'Google 请求过于频繁，请稍后重试。');
  if (status === 404) return new HttpError(404, '找不到请求的 Google 资源，或当前账号没有访问权限。');
  if (status === 400) return new HttpError(400, 'Google 请求参数或分页标记无效，请检查后重试。');
  return new HttpError(502, 'Google 暂时无法完成请求。');
}

function normalizeGoogleOptions(signalOrOptions?: AbortSignal | GoogleRequestOptions): GoogleRequestOptions {
  if (!signalOrOptions) return {};
  if (signalOrOptions instanceof AbortSignal) return { signal: signalOrOptions };
  return signalOrOptions;
}

export async function googleApiRequest<T>(
  url: string,
  token: string,
  schema: z.ZodType<T>,
  signalOrOptions?: AbortSignal | GoogleRequestOptions,
): Promise<T> {
  const options = normalizeGoogleOptions(signalOrOptions);
  const { signal, method = 'GET', body, rawBody, contentType } = options;
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let serializedBody: string | undefined;
  if (rawBody !== undefined) {
    if (contentType) headers['content-type'] = contentType;
    serializedBody = rawBody;
  } else if (body !== undefined) {
    headers['content-type'] = contentType ?? 'application/json; charset=utf-8';
    serializedBody = JSON.stringify(body);
  }
  try {
    const response = await fetch(url, {
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw googleErrorForStatus(response.status);
    }
    const parsed = schema.safeParse(await readBoundedJson(response));
    if (!parsed.success) throw new HttpError(502, 'Google 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) throw new HttpError(409, 'Google 请求已取消。');
    throw new HttpError(502, '无法连接 Google，请检查网络后重试。');
  }
}

export async function googleTextRequest(
  url: string,
  token: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw googleErrorForStatus(response.status);
    }
    if (!response.body) {
      const full = await response.text();
      const buffer = Buffer.from(full, 'utf8');
      if (buffer.byteLength <= maxBytes) return { text: full, truncated: false };
      return { text: new TextDecoder('utf-8', { fatal: false }).decode(buffer.subarray(0, maxBytes)), truncated: true };
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        if (total + value.byteLength > maxBytes) {
          const remaining = maxBytes - total;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
    return { text, truncated };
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
    const value: unknown = await readBoundedJson(response);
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
    const parsed = schema.safeParse(await readBoundedJson(response));
    if (!parsed.success) throw new HttpError(502, 'Figma 返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (options.signal?.aborted) throw new HttpError(409, 'Figma 请求已取消。');
    throw new HttpError(502, '无法连接 Figma，请检查网络后重试。');
  }
}

const feishuEnvelope = z.object({
  code: z.number().int(),
  msg: z.string().optional(),
  data: z.unknown().optional(),
});
const feishuAuthCodes = new Set([99991663, 99991664, 99991668, 99991677]);
const feishuPermissionCodes = new Set([99991672]);
const feishuRateLimitCodes = new Set([99991400]);

export async function feishuApiRequest<T>(
  path: string,
  token: string,
  schema: z.ZodType<T>,
  options: { method?: 'GET' | 'POST'; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const { method = 'GET', body, signal } = options;
  try {
    const response = await fetch(`https://open.feishu.cn${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    let value: unknown;
    try {
      value = await readBoundedJson(response);
    } catch {
      if (response.status === 401) throw new HttpError(401, '飞书授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, '飞书拒绝访问，请检查应用权限或授权范围。');
      if (response.status === 429) throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
      if (response.status === 404) throw new HttpError(404, '找不到目标飞书资源，或当前账号没有访问权限。');
      if (response.status === 400) throw new HttpError(400, '飞书请求参数无效，请检查后重试。');
      throw new HttpError(502, '飞书返回了无法识别的数据。');
    }
    const envelope = feishuEnvelope.safeParse(value);
    if (!envelope.success) {
      if (response.status === 401) throw new HttpError(401, '飞书授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, '飞书拒绝访问，请检查应用权限或授权范围。');
      if (response.status === 429) throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
      if (response.status === 404) throw new HttpError(404, '找不到目标飞书资源，或当前账号没有访问权限。');
      if (response.status === 400) throw new HttpError(400, '飞书请求参数无效，请检查后重试。');
      throw new HttpError(502, '飞书返回了无法识别的数据。');
    }
    if (envelope.data.code !== 0) {
      if (response.status === 401 || feishuAuthCodes.has(envelope.data.code)) {
        throw new HttpError(401, '飞书授权已失效，请重新连接。');
      }
      if (response.status === 403 || feishuPermissionCodes.has(envelope.data.code)) {
        throw new HttpError(403, '飞书拒绝访问，请检查应用权限或授权范围。');
      }
      if (response.status === 429 || feishuRateLimitCodes.has(envelope.data.code)) {
        throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
      }
      if (response.status === 404) throw new HttpError(404, '找不到目标飞书资源，或当前账号没有访问权限。');
      if (response.status === 400) throw new HttpError(400, '飞书请求参数无效，请检查后重试。');
      throw new HttpError(502, '飞书暂时无法完成请求。');
    }
    if (!response.ok) {
      if (response.status === 401) throw new HttpError(401, '飞书授权已失效，请重新连接。');
      if (response.status === 403) throw new HttpError(403, '飞书拒绝访问，请检查应用权限或授权范围。');
      if (response.status === 429) throw new HttpError(429, '飞书请求过于频繁，请稍后重试。');
      if (response.status === 404) throw new HttpError(404, '找不到目标飞书资源，或当前账号没有访问权限。');
      if (response.status === 400) throw new HttpError(400, '飞书请求参数无效，请检查后重试。');
      throw new HttpError(502, '飞书暂时无法完成请求。');
    }
    const parsed = schema.safeParse(envelope.data.data);
    if (!parsed.success) throw new HttpError(502, '飞书返回了无法识别的数据。');
    return parsed.data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (signal?.aborted) throw new HttpError(409, '飞书操作已取消。');
    throw new HttpError(502, '无法连接飞书，请检查网络后重试。');
  }
}

export async function runMcpHandler(action: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const data = await action();
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        isError: true,
        content: [{ type: 'text', text: error.issues[0]?.message ?? '输入无效。' }],
        _meta: { haloStatusCode: 400 },
      };
    }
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
