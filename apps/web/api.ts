import { z } from 'zod';

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const errorBody = z.object({ error: z.string() });
export const success = z.object({ ok: z.literal(true) });
export const session = z.object({ authenticated: z.boolean(), demo: z.boolean() });

export async function api<T>(path: string, schema: z.ZodType<T>, options?: {
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: object;
  signal?: AbortSignal;
}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method: options?.method ?? 'GET',
    headers: { ...(options?.method ? { 'x-halo-request': '1' } : {}), ...(options?.body ? { 'content-type': 'application/json' } : {}) },
    body: options?.body ? JSON.stringify(options.body) : undefined,
    signal: options?.signal,
  });
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const details = errorBody.safeParse(data);
    throw new ApiError(response.status, details.success ? details.data.error : '暂时无法连接 Halo。');
  }
  return schema.parse(data);
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : '请求暂时失败，请重试。';
}
