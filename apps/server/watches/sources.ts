import { z } from 'zod';
import {
  calendarWatchCalendar,
  calendarWatchCandidate,
  gmailWatchCandidate,
} from '../../../packages/contracts/watches.ts';
import type {
  CalendarWatchCandidate,
  GmailWatchCandidate,
  WatchInput,
  WatchServiceId,
} from '../../../packages/contracts/watches.ts';
import { mapGmailMetadata } from '../connectors/google/gmail-metadata.ts';
import { allDayEndInstant } from '../storage/watches.ts';
import type { WatchObservation } from './evaluate.ts';

export const MAX_WATCH_RESPONSE_BYTES = 1_048_576; // 1 MiB
export const MAX_GMAIL_THREAD_MESSAGES = 200;
export const WATCH_REQUEST_TIMEOUT_MS = 20_000;

export type WatchSourceErrorKind = 'transient' | 'rate_limited' | 'auth_invalid' | 'blocked';

export class WatchSourceError extends Error {
  readonly kind: WatchSourceErrorKind;
  readonly code: string;
  readonly retryAfterAt: number | null;
  readonly userMessage: string;

  constructor(options: {
    kind: WatchSourceErrorKind;
    code: string;
    message: string;
    userMessage?: string;
    retryAfterAt?: number | null;
  }) {
    super(options.message);
    this.kind = options.kind;
    this.code = options.code;
    this.retryAfterAt = options.retryAfterAt ?? null;
    this.userMessage = options.userMessage ?? options.message;
  }
}

export type WatchTokenProvider = <T>(
  serviceId: WatchServiceId,
  expected: { subject: string; serviceRevision: string },
  action: (token: string) => Promise<T>,
) => Promise<T>;

export type WatchSourceReader = {
  observe(params: {
    input: WatchInput;
    etag: string | null;
    expected: { subject: string; serviceRevision: string };
    signal: AbortSignal;
    now: number;
  }): Promise<WatchObservation>;
};

export function parseRetryAfter(headers: Headers, now: number): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return now + Math.min(3600, Math.ceil(seconds)) * 1000;
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate) && parsedDate > now) {
      return Math.min(now + 3_600_000, parsedDate);
    }
  }
  const rateReset = headers.get('x-ratelimit-reset');
  if (rateReset) {
    const epochSeconds = Number(rateReset.trim());
    if (Number.isFinite(epochSeconds) && epochSeconds * 1000 > now) {
      return Math.min(now + 3_600_000, Math.ceil(epochSeconds * 1000));
    }
  }
  return null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<{ text: string; exceeded: boolean }> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    await response.body?.cancel();
    return { text: '', exceeded: true };
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { text: '', exceeded: true };
    return { text, exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { text: '', exceeded: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), exceeded: false };
}

const googleErrorBody = z.object({
  error: z.object({
    code: z.number().optional(),
    status: z.string().optional(),
    errors: z.object({ reason: z.string().optional() }).array().optional(),
  }).optional(),
});

const GOOGLE_RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
  'backendError',
]);

function classifyGoogleError(status: number, headers: Headers, bodyText: string, now: number): WatchSourceError {
  const retryAfterAt = parseRetryAfter(headers, now) ?? now + 60_000;
  let reasons: string[] = [];
  let errorStatus = '';
  try {
    const parsed = googleErrorBody.safeParse(JSON.parse(bodyText));
    if (parsed.success) {
      errorStatus = parsed.data.error?.status ?? '';
      reasons = (parsed.data.error?.errors ?? []).map((entry) => entry.reason ?? '').filter(Boolean);
    }
  } catch {
    // Ignore unparseable error payloads.
  }

  if (status === 401) {
    return new WatchSourceError({
      kind: 'auth_invalid',
      code: 'auth_invalid',
      message: 'Google 授权已失效，请重新连接。',
    });
  }
  if (status === 429 || (status === 403 && (reasons.some((r) => GOOGLE_RATE_LIMIT_REASONS.has(r)) || errorStatus === 'RESOURCE_EXHAUSTED'))) {
    return new WatchSourceError({
      kind: 'rate_limited',
      code: 'rate_limited',
      message: 'Google 请求过于频繁，已进入冷却。',
      retryAfterAt,
    });
  }
  if (status === 403) {
    if (reasons.includes('insufficientPermissions') || errorStatus === 'PERMISSION_DENIED') {
      return new WatchSourceError({
        kind: 'blocked',
        code: 'permission_denied',
        message: '当前账号无权读取该 Google 资源，已暂停检查。',
      });
    }
    return new WatchSourceError({
      kind: 'blocked',
      code: 'forbidden',
      message: 'Google 拒绝访问该目标对象，已暂停检查。',
    });
  }
  if (status === 404 || status === 410) {
    return new WatchSourceError({
      kind: 'blocked',
      code: 'target_not_found',
      message: '找不到目标 Google 资源，或当前账号无权访问，已暂停检查。',
    });
  }
  if (status >= 300 && status < 400) {
    return new WatchSourceError({
      kind: 'blocked',
      code: 'target_moved',
      message: '目标地址发生重定向，请核对目标后重新启用。',
    });
  }
  if (status >= 500) {
    return new WatchSourceError({
      kind: 'transient',
      code: `http_${status}`,
      message: 'Google 服务暂时不可用。',
    });
  }
  return new WatchSourceError({
    kind: 'blocked',
    code: `http_${status}`,
    message: '目标参数无效或不受支持，已暂停检查。',
  });
}

function classifyGitHubError(status: number, headers: Headers, bodyText: string, now: number): WatchSourceError {
  if (status === 401) {
    return new WatchSourceError({
      kind: 'auth_invalid',
      code: 'auth_invalid',
      message: 'GitHub 令牌无效或已过期，请重新连接。',
    });
  }
  const remaining = headers.get('x-ratelimit-remaining');
  const isRateLimit = status === 429
    || (status === 403 && (remaining === '0' || headers.has('retry-after') || /rate limit/i.test(bodyText)));
  if (isRateLimit) {
    const retryAfterAt = parseRetryAfter(headers, now) ?? now + 60_000;
    return new WatchSourceError({
      kind: 'rate_limited',
      code: 'rate_limited',
      message: 'GitHub 触发限流，已进入冷却。',
      retryAfterAt,
    });
  }
  if (status === 301 || status === 302 || status === 307 || status === 308) {
    return new WatchSourceError({
      kind: 'blocked',
      code: 'target_moved',
      message: 'GitHub 仓库或 Issue 地址已变更/转移，请核对新目标后重新启用。',
    });
  }
  if (status === 403) {
    return new WatchSourceError({
      kind: 'blocked',
      code: 'forbidden',
      message: '当前 GitHub 连接无权读取该 Issue，已暂停检查。',
    });
  }
  if (status === 404 || status === 410) {
    return new WatchSourceError({
      kind: 'blocked',
      code: 'target_not_found',
      message: '找不到该 GitHub Issue 或仓库无访问权限，已暂停检查。',
    });
  }
  if (status >= 500) {
    return new WatchSourceError({
      kind: 'transient',
      code: `http_${status}`,
      message: 'GitHub 暂时无法完成请求。',
    });
  }
  return new WatchSourceError({
    kind: 'blocked',
    code: `http_${status}`,
    message: 'GitHub Issue 参数无效，已暂停检查。',
  });
}

const gmailHeader = z.object({ name: z.string(), value: z.string() });
const gmailThreadResponse = z.object({
  id: z.string(),
  messages: z.object({
    id: z.string(),
    threadId: z.string().optional(),
    internalDate: z.string().optional(),
    labelIds: z.string().array().default([]),
    payload: z.object({
      headers: gmailHeader.array().optional(),
    }).optional(),
  }).array().default([]),
});

const githubIssueResponse = z.object({
  id: z.union([z.number().int(), z.string()]),
  node_id: z.string().min(1).optional(),
  number: z.number().int(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullable().optional(),
  updated_at: z.string().optional(),
  pull_request: z.unknown().optional(),
});

const calendarDateOrTime = z.object({
  date: z.iso.date().optional(),
  dateTime: z.string().optional(),
  timeZone: z.string().optional(),
});

const calendarEventResponse = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  updated: z.string().optional(),
  recurrence: z.string().array().optional(),
  start: calendarDateOrTime.optional(),
  end: calendarDateOrTime.optional(),
});

async function watchFetch(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs = WATCH_REQUEST_TIMEOUT_MS,
  maxBytes = MAX_WATCH_RESPONSE_BYTES,
) {
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const response = await fetch(url, { ...init, redirect: 'manual', signal: combined });
    if (response.status === 401 || response.status === 429 || response.status === 304) {
      void response.body?.cancel().catch(() => undefined);
      return { response, text: '', exceeded: false };
    }
    return { response, ...await readBoundedText(response, maxBytes) };
  } catch (error) {
    if (signal.aborted) {
      throw new WatchSourceError({ kind: 'transient', code: 'aborted', message: '检查已取消。' });
    }
    const isTimeout = combined.aborted || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
    throw new WatchSourceError({
      kind: 'transient',
      code: isTimeout ? 'timeout' : 'network_error',
      message: isTimeout ? '请求超时。' : '网络连接失败。',
    });
  }
}

export function createConnectorWatchSourceReader(withWatchToken: WatchTokenProvider): WatchSourceReader {
  return {
    async observe({ input, etag, expected, signal, now }) {
      if (input.rule.kind === 'gmail.reply') {
        const rule = input.rule;
        return withWatchToken('gmail', expected, async (token) => {
          const fields = 'id,messages(id,threadId,internalDate,labelIds,payload/headers)';
          const query = new URLSearchParams({
            format: 'metadata',
            metadataHeaders: 'From',
            fields,
          });
          const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(rule.threadId)}?${query}`;
          const { response, text, exceeded } = await watchFetch(url, { headers: { authorization: `Bearer ${token}` } }, signal);
          if (exceeded) {
            throw new WatchSourceError({
              kind: 'blocked',
              code: 'thread_too_large',
              message: '该邮件线程过大，首版暂不支持持续关注。',
            });
          }
          if (!response.ok) throw classifyGoogleError(response.status, response.headers, text, now);

          let raw: unknown;
          try { raw = JSON.parse(text); }
          catch { throw new WatchSourceError({ kind: 'transient', code: 'invalid_json', message: 'Gmail 返回了无法解析的数据。' }); }
          const parsed = gmailThreadResponse.safeParse(raw);
          if (!parsed.success || parsed.data.id !== rule.threadId) {
            throw new WatchSourceError({ kind: 'transient', code: 'invalid_payload', message: 'Gmail 返回的数据结构异常。' });
          }
          if (parsed.data.messages.length > MAX_GMAIL_THREAD_MESSAGES) {
            throw new WatchSourceError({
              kind: 'blocked',
              code: 'thread_too_large',
              message: `该邮件线程超过 ${MAX_GMAIL_THREAD_MESSAGES} 封消息，首版暂不支持持续关注。`,
            });
          }
          return {
            kind: 'gmail.reply',
            threadId: parsed.data.id,
            messages: parsed.data.messages.map((msg) => {
              const internalDate = msg.internalDate !== undefined && /^\d+$/.test(msg.internalDate)
                ? Number(msg.internalDate)
                : null;
              const fromHeader = msg.payload?.headers?.find((h) => h.name.toLowerCase() === 'from')?.value ?? null;
              return {
                id: msg.id,
                threadId: msg.threadId ?? parsed.data.id,
                internalDate: internalDate !== null && Number.isSafeInteger(internalDate) ? internalDate : null,
                labelIds: msg.labelIds,
                fromRaw: fromHeader,
              };
            }),
          };
        });
      }

      if (input.rule.kind === 'github.issue_state') {
        const rule = input.rule;
        return withWatchToken('github', expected, async (token) => {
          const url = `https://api.github.com/repos/${encodeURIComponent(rule.owner)}/${encodeURIComponent(rule.repository)}/issues/${rule.number}`;
          const headers: Record<string, string> = {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'x-github-api-version': '2026-03-10',
          };
          if (etag) headers['if-none-match'] = etag;
          const { response, text, exceeded } = await watchFetch(url, { headers }, signal);
          if (response.status === 304) {
            return { kind: 'github.not_modified' };
          }
          if (exceeded) {
            throw new WatchSourceError({
              kind: 'blocked',
              code: 'response_too_large',
              message: 'GitHub Issue 响应过大，已暂停检查。',
            });
          }
          if (!response.ok) throw classifyGitHubError(response.status, response.headers, text, now);

          let raw: unknown;
          try { raw = JSON.parse(text); }
          catch { throw new WatchSourceError({ kind: 'transient', code: 'invalid_json', message: 'GitHub 返回了无法解析的数据。' }); }
          const parsed = githubIssueResponse.safeParse(raw);
          if (!parsed.success || parsed.data.number !== rule.number) {
            throw new WatchSourceError({ kind: 'transient', code: 'invalid_payload', message: 'GitHub 返回的数据结构异常。' });
          }
          if (parsed.data.pull_request !== undefined) {
            throw new WatchSourceError({
              kind: 'blocked',
              code: 'pull_request_unsupported',
              message: '该编号是 Pull Request，首版仅支持关注 Issue 状态。',
            });
          }
          const updatedAt = parsed.data.updated_at ? Date.parse(parsed.data.updated_at) : Number.NaN;
          return {
            kind: 'github.issue_state',
            resourceId: parsed.data.node_id ?? String(parsed.data.id),
            state: parsed.data.state,
            stateReason: parsed.data.state_reason ?? null,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
            etag: response.headers.get('etag'),
          };
        });
      }

      // calendar.event_time
      const rule = input.rule;
      return withWatchToken('calendar', expected, async (token) => {
        const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(rule.calendarId)}/events/${encodeURIComponent(rule.eventId)}`;
        const { response, text, exceeded } = await watchFetch(url, { headers: { authorization: `Bearer ${token}` } }, signal);
        if (exceeded) {
          throw new WatchSourceError({
            kind: 'blocked',
            code: 'response_too_large',
            message: '日历事件响应过大，已暂停检查。',
          });
        }
        if (!response.ok) throw classifyGoogleError(response.status, response.headers, text, now);

        let raw: unknown;
        try { raw = JSON.parse(text); }
        catch { throw new WatchSourceError({ kind: 'transient', code: 'invalid_json', message: 'Google Calendar 返回了无法解析的数据。' }); }
        const parsed = calendarEventResponse.safeParse(raw);
        if (!parsed.success || parsed.data.id !== rule.eventId) {
          throw new WatchSourceError({ kind: 'transient', code: 'invalid_payload', message: 'Google Calendar 返回的数据结构异常。' });
        }
        if (parsed.data.recurrence && parsed.data.recurrence.length > 0) {
          throw new WatchSourceError({
            kind: 'blocked',
            code: 'recurring_master_unsupported',
            message: '不支持关注整个重复日程系列，请选择具体某一场日程实例。',
          });
        }
        const updatedAt = parsed.data.updated ? Date.parse(parsed.data.updated) : Number.NaN;
        if (parsed.data.status === 'cancelled') {
          return {
            kind: 'calendar.event_time',
            cancelled: true,
            summary: parsed.data.summary?.slice(0, 200) ?? null,
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
          };
        }

        const start = parsed.data.start;
        const end = parsed.data.end;
        if (start?.date && end?.date) {
          return {
            kind: 'calendar.event_time',
            cancelled: false,
            allDay: true,
            startDate: start.date,
            endDate: end.date,
            endMs: allDayEndInstant(end.date, input.timezone),
            summary: (parsed.data.summary ?? '').slice(0, 200),
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
          };
        }
        if (start?.dateTime && end?.dateTime) {
          const startMs = Date.parse(start.dateTime);
          const endMs = Date.parse(end.dateTime);
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
            throw new WatchSourceError({ kind: 'transient', code: 'invalid_payload', message: '日程起止时间无效。' });
          }
          return {
            kind: 'calendar.event_time',
            cancelled: false,
            allDay: false,
            startMs,
            endMs,
            summary: (parsed.data.summary ?? '').slice(0, 200),
            updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
          };
        }
        throw new WatchSourceError({ kind: 'transient', code: 'invalid_payload', message: '日程缺少有效的起止时间字段。' });
      });
    },
  };
}

function parseCandidate<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      throw new WatchSourceError({
        kind: 'transient', code: error instanceof SyntaxError ? 'invalid_json' : 'invalid_payload',
        message: 'Google 返回了无法识别的数据。',
      });
    }
    throw error;
  }
}

// Controlled read-only candidate list helpers for manual form selection (no message body or attachments).
export async function fetchGmailWatchCandidates(
  token: string,
  options: { query?: string; limit?: number; signal?: AbortSignal; now?: number } = {},
): Promise<GmailWatchCandidate[]> {
  const now = options.now ?? Date.now();
  const signal = options.signal ?? new AbortController().signal;
  const maxResults = Math.min(20, Math.max(1, options.limit ?? 15));
  const q = ['in:sent', options.query?.trim() ?? ''].filter(Boolean).join(' ');
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${new URLSearchParams({ q, maxResults: String(maxResults) })}`;
  const { response: listRes, ...listBody } = await watchFetch(listUrl, { headers: { authorization: `Bearer ${token}` } }, signal, 15_000);
  if (listBody.exceeded) throw new WatchSourceError({ kind: 'transient', code: 'response_too_large', message: '候选邮件列表响应过大。' });
  if (!listRes.ok) throw classifyGoogleError(listRes.status, listRes.headers, listBody.text, now);

  const listed = parseCandidate(() => z.object({
    messages: z.object({ id: z.string(), threadId: z.string() }).array().default([]),
  }).parse(JSON.parse(listBody.text)));

  const items = await mapGmailMetadata(listed.messages.slice(0, maxResults), signal, async (entry, signal) => {
    const fields = 'id,threadId,internalDate,payload/headers';
    const metaQuery = new URLSearchParams({ format: 'metadata', fields });
    metaQuery.append('metadataHeaders', 'Subject');
    metaQuery.append('metadataHeaders', 'To');
    metaQuery.append('metadataHeaders', 'Date');
    const msgUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(entry.id)}?${metaQuery}`;
    const { response: msgRes, ...msgBody } = await watchFetch(msgUrl, { headers: { authorization: `Bearer ${token}` } }, signal, 15_000, 256_000);
    if (msgRes.status === 401 || msgRes.status === 429) {
      throw classifyGoogleError(msgRes.status, msgRes.headers, msgBody.text, now);
    }
    if (msgBody.exceeded || !msgRes.ok) return undefined;
    const parsed = parseCandidate(() => z.object({
      id: z.string(),
      threadId: z.string().optional(),
      internalDate: z.string().optional(),
      payload: z.object({ headers: gmailHeader.array().optional() }).optional(),
    }).parse(JSON.parse(msgBody.text)));
    const headers = parsed.payload?.headers ?? [];
    const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name)?.value.slice(0, 500) ?? '';
    const sentAt = parsed.internalDate && /^\d+$/.test(parsed.internalDate) ? Number(parsed.internalDate) : null;
    return parseCandidate(() => gmailWatchCandidate.parse({
      threadId: parsed.threadId ?? entry.threadId,
      sentMessageId: parsed.id,
      subject: get('subject') || '(无主题)',
      to: get('to'),
      date: get('date'),
      sentAt: sentAt !== null && Number.isSafeInteger(sentAt) ? sentAt : null,
    }));
  });
  return items.filter((item) => item !== undefined);
}

export async function fetchCalendarWatchCandidates(
  token: string,
  options: { calendarId?: string; timezone: string; daysAhead?: number; signal?: AbortSignal; now?: number },
): Promise<{
  calendars: z.infer<typeof calendarWatchCalendar>[];
  selectedCalendarId: string | null;
  items: CalendarWatchCandidate[];
}> {
  const now = options.now ?? Date.now();
  const signal = options.signal ?? new AbortController().signal;
  const calUrl = 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=30';
  const { response: calRes, ...calBody } = await watchFetch(calUrl, { headers: { authorization: `Bearer ${token}` } }, signal, 15_000);
  if (calBody.exceeded) throw new WatchSourceError({ kind: 'transient', code: 'response_too_large', message: '日历列表响应过大。' });
  if (!calRes.ok) throw classifyGoogleError(calRes.status, calRes.headers, calBody.text, now);

  const calParsed = parseCandidate(() => z.object({
    items: z.object({
      id: z.string(),
      summary: z.string().default(''),
      timeZone: z.string().optional(),
      primary: z.boolean().default(false),
    }).array().default([]),
  }).parse(JSON.parse(calBody.text)));

  const calendars = parseCandidate(() => calParsed.items.map((item) => calendarWatchCalendar.parse(item)));
  const selectedCalendarId = options.calendarId
    ?? calendars.find((c) => c.primary)?.id
    ?? calendars[0]?.id
    ?? null;

  if (!selectedCalendarId) {
    return { calendars, selectedCalendarId: null, items: [] };
  }

  const daysAhead = Math.min(60, Math.max(1, options.daysAhead ?? 14));
  const timeMin = new Date(now - 3_600_000).toISOString();
  const timeMax = new Date(now + daysAhead * 86_400_000).toISOString();
  const eventQuery = new URLSearchParams({
    maxResults: '30',
    timeMin,
    timeMax,
    timeZone: options.timezone,
    singleEvents: 'true',
    orderBy: 'startTime',
    showDeleted: 'false',
  });
  const evUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(selectedCalendarId)}/events?${eventQuery}`;
  const { response: evRes, ...evBody } = await watchFetch(evUrl, { headers: { authorization: `Bearer ${token}` } }, signal, 15_000);
  if (evBody.exceeded) throw new WatchSourceError({ kind: 'transient', code: 'response_too_large', message: '日程列表响应过大。' });
  if (!evRes.ok) throw classifyGoogleError(evRes.status, evRes.headers, evBody.text, now);

  const evParsed = parseCandidate(() => z.object({
    items: calendarEventResponse.array().default([]),
  }).parse(JSON.parse(evBody.text)));

  const items: CalendarWatchCandidate[] = [];
  for (const ev of evParsed.items) {
    if (ev.status === 'cancelled' || (ev.recurrence && ev.recurrence.length > 0)) continue;
    const { start, end } = ev;
    if (start?.date && end?.date) {
      items.push(parseCandidate(() => calendarWatchCandidate.parse({
        calendarId: selectedCalendarId,
        eventId: ev.id,
        summary: (ev.summary ?? '(无标题日程)').slice(0, 500),
        start: start.date,
        end: end.date,
        allDay: true,
      })));
    } else if (start?.dateTime && end?.dateTime) {
      items.push(parseCandidate(() => calendarWatchCandidate.parse({
        calendarId: selectedCalendarId,
        eventId: ev.id,
        summary: (ev.summary ?? '(无标题日程)').slice(0, 500),
        start: start.dateTime,
        end: end.dateTime,
        allDay: false,
      })));
    }
  }
  return { calendars, selectedCalendarId, items };
}
