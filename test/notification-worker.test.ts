import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function worker() {
  const listeners = new Map<string, (event: object) => void>();
  const calls: string[] = [];
  const windows = ['/', '/inbox'].map(path => ({
    url: 'https://halo.example' + path,
    focus: async () => calls.push(path),
    postMessage: (value: string) => calls.push(value),
  }));
  const script = readFileSync(new URL('../apps/web/public/halo-sw.js', import.meta.url), 'utf8');
  runInNewContext(script, { URL, self: {
    addEventListener: listeners.set.bind(listeners),
    clients: { matchAll: async () => windows, openWindow: async (url: string) => calls.push('open' + url) },
    registration: { showNotification: async (_name: string, options: { tag?: string }) => calls.push(options.tag ?? 'generic') },
  } });
  async function fire(type: string, data?: unknown) {
    let pending: Promise<unknown> | undefined;
    listeners.get(type)!({ data, notification: { close() {} }, waitUntil(value: Promise<unknown>) { pending = value; } });
    assert.ok(pending, 'the worker must keep the event alive');
    await pending;
  }
  return { calls, fire, windows };
}

test('notification worker tolerates invalid pushes and prefers open inbox tabs', async () => {
  const { calls, fire, windows } = worker();
  await fire('push');
  await fire('push', { json: () => ({ event: 7 }) });
  await fire('push', { json: () => JSON.parse('{') });
  await fire('push', { json: () => ({ event: 'id' }) });
  await fire('notificationclick');
  windows.pop();
  await fire('notificationclick');
  windows.pop();
  await fire('notificationclick');
  assert.deepEqual(calls, ['generic', 'generic', 'generic', 'id', '/inbox', '/', 'halo.openInbox', 'open/inbox']);
});

test('a closed tab or a settings-only window falls back to opening the inbox', async () => {
  const { calls, fire, windows } = worker();
  windows.splice(1);
  const client = windows[0]!;
  client.focus = async () => { throw new Error('tab closed'); };
  await fire('notificationclick');
  client.url = 'https://halo.example/settings';
  client.focus = async () => calls.push('unexpected focus');
  await fire('notificationclick');
  assert.deepEqual(calls, ['open/inbox', 'open/inbox']);
});
