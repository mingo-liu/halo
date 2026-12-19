import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createConnectorWatchSourceReader,
  fetchCalendarWatchCandidates,
  fetchGmailWatchCandidates,
  MAX_GMAIL_THREAD_MESSAGES,
  WatchSourceError,
} from '../apps/server/watches/sources.ts';

const noopTokenProvider = async <T>(_serviceId: string, _expected: { subject: string; serviceRevision: string }, action: (token: string) => Promise<T>) => action('test-token');
const expected = { subject: 'sub-1', serviceRevision: '00000000-0000-4000-8000-000000000001' };

test('Gmail source requests metadata with strict fields parameter (no snippet/body) and rejects oversized threads', async (t) => {
  let requestedUrl = '';
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    requestedUrl = String(url);
    return Response.json({
      id: 'th_1',
      messages: [
        {
          id: 'm1',
          threadId: 'th_1',
          internalDate: '1700000000000',
          labelIds: ['SENT'],
          payload: { headers: [{ name: 'From', value: 'me@example.com' }] },
        },
      ],
    });
  });

  const reader = createConnectorWatchSourceReader(noopTokenProvider);
  const obs = await reader.observe({
    input: { title: 'Quote', timezone: 'UTC', intervalMinutes: 15, rule: { kind: 'gmail.reply', threadId: 'th_1', sentMessageId: 'm1' } },
    etag: null,
    expected,
    signal: new AbortController().signal,
    now: 1700000001000,
  });

  assert.match(requestedUrl, /format=metadata/);
  assert.match(requestedUrl, /metadataHeaders=From/);
  assert.match(requestedUrl, /fields=id%2Cmessages/);
  assert.doesNotMatch(requestedUrl, /snippet/);
  assert.equal(obs.kind, 'gmail.reply');
  if (obs.kind === 'gmail.reply') {
    assert.equal(obs.messages.length, 1);
    assert.equal(obs.messages[0]?.fromRaw, 'me@example.com');
  }

  // Oversized thread (> 200 messages) -> blocked thread_too_large.
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'th_big',
    messages: Array.from({ length: MAX_GMAIL_THREAD_MESSAGES + 1 }, (_, i) => ({
      id: `m${i}`, threadId: 'th_big', internalDate: String(1700000000000 + i), labelIds: [],
    })),
  }));
  await assert.rejects(
    reader.observe({
      input: { title: 'Big', timezone: 'UTC', intervalMinutes: 15, rule: { kind: 'gmail.reply', threadId: 'th_big', sentMessageId: 'm0' } },
      etag: null,
      expected,
      signal: new AbortController().signal,
      now: 1700000001000,
    }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'blocked' && err.code === 'thread_too_large',
  );
});

test('GitHub source handles ETag 304, rejects PRs, treats 301 redirect as blocked, and parses 429 Retry-After', async (t) => {
  const reader = createConnectorWatchSourceReader(noopTokenProvider);
  const input = {
    title: 'Issue 9',
    timezone: 'UTC',
    intervalMinutes: 15 as const,
    rule: { kind: 'github.issue_state' as const, owner: 'octo', repository: 'halo', number: 9 },
  };

  let seenIfNoneMatch: string | null = null;
  t.mock.method(globalThis, 'fetch', async (_url: string | URL, init?: RequestInit) => {
    seenIfNoneMatch = new Headers(init?.headers).get('if-none-match');
    assert.equal(init?.redirect, 'manual');
    return new Response(null, { status: 304 });
  });
  const obs304 = await reader.observe({ input, etag: '"v1"', expected, signal: new AbortController().signal, now: 1000 });
  assert.equal(seenIfNoneMatch, '"v1"');
  assert.equal(obs304.kind, 'github.not_modified');

  // PR rejected -> blocked.
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 123, node_id: 'PR_1', number: 9, state: 'open', pull_request: { url: 'https://api.github.com/...' },
  }));
  await assert.rejects(
    reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 1000 }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'blocked' && err.code === 'pull_request_unsupported',
  );

  // 301 redirect -> blocked target_moved (not 502 transient).
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 301, headers: { location: 'https://api.github.com/repos/new/halo/issues/9' } }));
  await assert.rejects(
    reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 1000 }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'blocked' && err.code === 'target_moved',
  );

  // 403 rate limit with x-ratelimit-reset -> rate_limited with retryAfterAt.
  t.mock.method(globalThis, 'fetch', async () => new Response('API rate limit exceeded', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '100' },
  }));
  await assert.rejects(
    reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 10_000 }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'rate_limited' && err.retryAfterAt === 100_000,
  );
});

test('Calendar source rejects recurring master event, accepts minimal cancelled event, and blocks on 404', async (t) => {
  const reader = createConnectorWatchSourceReader(noopTokenProvider);
  const input = {
    title: 'Design Review',
    timezone: 'Asia/Singapore',
    intervalMinutes: 15 as const,
    rule: { kind: 'calendar.event_time' as const, calendarId: 'primary', eventId: 'ev_1' },
  };

  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'ev_1',
    status: 'confirmed',
    summary: 'Weekly sync',
    recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
    start: { dateTime: '2026-12-18T10:00:00Z' },
    end: { dateTime: '2026-12-18T11:00:00Z' },
  }));
  await assert.rejects(
    reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 1000 }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'blocked' && err.code === 'recurring_master_unsupported',
  );

  // Minimal cancelled response without start/end/summary.
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'ev_1', status: 'cancelled' }));
  const cancelled = await reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 1000 });
  assert.equal(cancelled.kind, 'calendar.event_time');
  if (cancelled.kind === 'calendar.event_time') {
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.summary, null);
  }

  // 404 -> blocked.
  t.mock.method(globalThis, 'fetch', async () => new Response('Not found', { status: 404 }));
  await assert.rejects(
    reader.observe({ input, etag: null, expected, signal: new AbortController().signal, now: 1000 }),
    (err: unknown) => err instanceof WatchSourceError && err.kind === 'blocked' && err.code === 'target_not_found',
  );
});

test('Candidate fetchers return minimal metadata for Gmail sent messages and expanded Calendar events', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const href = String(url);
    if (href.includes('/users/me/messages?')) {
      return Response.json({ messages: [{ id: 'm1', threadId: 'th1' }] });
    }
    if (href.includes('/users/me/messages/m1')) {
      return Response.json({
        id: 'm1',
        threadId: 'th1',
        internalDate: '1700000000000',
        payload: { headers: [{ name: 'Subject', value: 'Quote' }, { name: 'To', value: 'c@example.com' }, { name: 'Date', value: 'Mon' }] },
      });
    }
    if (href.includes('/calendarList')) {
      return Response.json({ items: [{ id: 'primary', summary: 'Primary', primary: true }] });
    }
    return Response.json({
      items: [
        { id: 'ev_instance', status: 'confirmed', summary: 'Review', start: { dateTime: '2026-12-18T10:00:00Z' }, end: { dateTime: '2026-12-18T11:00:00Z' } },
      ],
    });
  });

  const gmail = await fetchGmailWatchCandidates('tok');
  assert.equal(gmail.length, 1);
  assert.equal(gmail[0]?.sentMessageId, 'm1');

  const cal = await fetchCalendarWatchCandidates('tok', { timezone: 'UTC' });
  assert.equal(cal.selectedCalendarId, 'primary');
  assert.equal(cal.items.length, 1);
  assert.equal(cal.items[0]?.eventId, 'ev_instance');
});

test('candidate loaders classify broken streams and invalid provider payloads as source errors', async (t) => {
  let response = new Response(new ReadableStream({ start(controller) { controller.error(new Error('reset')); } }));
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(fetchGmailWatchCandidates('token'), { name: 'Error', kind: 'transient', code: 'network_error' });
  response = new Response('{');
  await assert.rejects(fetchGmailWatchCandidates('token'), { code: 'invalid_json' });
  response = Response.json({ items: [{ id: '..' }] });
  await assert.rejects(fetchCalendarWatchCandidates('token', { timezone: 'UTC' }), { code: 'invalid_payload' });
});

test('Gmail stops queued metadata requests on authentication or rate limits without reading the body', async (t) => {
  let status = 401;
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/messages?')) return Response.json({
      messages: Array.from({ length: 10 }, (_, i) => ({ id: String(i), threadId: 'th' })),
    });
    count++;
    return new Response(new ReadableStream({ start(controller) { controller.error(new Error('reset')); } }), { status });
  });
  for (status of [401, 429]) {
    count = 0;
    await assert.rejects(fetchGmailWatchCandidates('token'), { kind: status === 401 ? 'auth_invalid' : 'rate_limited' });
    assert.ok(count <= 4);
  }
});
