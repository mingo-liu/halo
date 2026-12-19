import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('notification worker tolerates invalid pushes and prefers open inbox tabs', async () => {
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
    await pending;
  }
  await fire('push');
  await fire('push', { json: () => JSON.parse('{') });
  await fire('push', { json: () => ({ event: 'id' }) });
  await fire('notificationclick');
  windows.pop();
  await fire('notificationclick');
  windows.pop();
  await fire('notificationclick');
  assert.deepEqual(calls, ['generic', 'generic', 'id', '/inbox', '/', 'halo.openInbox', 'open/inbox']);
});
