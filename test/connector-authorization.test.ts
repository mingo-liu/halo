import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { authorizeConnector, googleAuthorizationChannel } from '../apps/web/settings/connector-authorization.ts';
import type { ConnectorView } from '../packages/contracts/connectors.ts';

const gmail: ConnectorView = {
  id: 'gmail', providerId: 'google', name: 'Gmail', description: '', category: 'communication',
  featured: true, icon: 'gmail', configured: true, interactionMode: 'popup',
  connection: { status: 'disconnected' }, tools: [], supportsTokenAuth: false,
};
const state = 'a'.repeat(43);
const url = 'https://accounts.google.com/o/oauth2/v2/auth';
const authorize = '/api/connectors/gmail/authorize';

function fixture(t: TestContext) {
  const controller = new AbortController();
  const navigated = Promise.withResolvers<string>();
  const requests: string[] = [];
  const cancellations: unknown[] = [];
  const popup = {
    closed: false,
    document: { title: '', body: { textContent: '' } },
    location: { replace: navigated.resolve },
    close() { this.closed = true; },
  };
  const open = t.mock.fn(() => popup);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    requests.push(path);
    if (path === authorize) return Response.json({ kind: 'popup', url, state });
    if (path === authorize + '/cancel') {
      cancellations.push(JSON.parse(String(options.body)));
      return Response.json({ ok: true });
    }
    assert.equal(path, '/api/connectors/gmail');
    return Response.json({ ...gmail, connection: { status: 'connected', accountLabel: 'fixture', checkedAt: 1, message: '' } });
  });
  const sender = new BroadcastChannel(googleAuthorizationChannel(state));
  t.after(() => { controller.abort(); sender.close(); });
  return { popup, open, requests, cancellations, controller, sender, navigated: navigated.promise };
}

test('popup opens during the click, ignores invalid outcomes and reads the confirmed connection', async (t) => {
  const { open, controller, sender, requests, popup, navigated } = fixture(t);
  const result = authorizeConnector(gmail, async () => true, controller.signal);
  assert.equal(open.mock.callCount(), 1);
  assert.equal(await navigated, url);
  sender.postMessage({ state: 'b'.repeat(43), result: 'denied' });
  sender.postMessage({ state, result: 'unknown' });
  sender.postMessage({ state, result: 'connected' });
  assert.equal((await result)?.connection.status, 'connected');
  assert.equal(popup.closed, true);
  assert.deepEqual(requests, [authorize, '/api/connectors/gmail']);
});

test('a failed settings save closes the blank popup without starting authorization', async (t) => {
  const { controller, popup, requests } = fixture(t);
  assert.equal(await authorizeConnector(gmail, async () => false, controller.signal), undefined);
  assert.equal(popup.closed, true);
  assert.deepEqual(requests, []);
});

for (const reason of ['closed', 'aborted', 'expired', 'denied']) {
  test(`popup ${reason} cancels the pending state exactly once`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const { controller, sender, requests, cancellations, popup, navigated } = fixture(t);
    const result = authorizeConnector(gmail, async () => true, controller.signal);
    await navigated;
    const rejection = assert.rejects(result, reason === 'expired' ? /过期/ : /取消/);
    if (reason === 'closed') {
      popup.closed = true;
      t.mock.timers.tick(500);
    } else if (reason === 'aborted') controller.abort();
    else if (reason === 'expired') t.mock.timers.tick(600_000);
    else sender.postMessage({ state, result: 'denied' });
    await rejection;
    assert.equal(popup.closed, true);
    assert.deepEqual(requests, [authorize, authorize + '/cancel']);
    assert.deepEqual(cancellations, [{ state }]);
  });
}

test('an abort during the authorization request prevents a late redirect', async (t) => {
  const controller = new AbortController();
  const assign = t.mock.fn();
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  t.mock.method(globalThis, 'fetch', async () => {
    controller.abort();
    return Response.json({ kind: 'redirect', url: 'https://github.com/login/oauth/authorize' });
  });
  const github = { ...gmail, id: 'github', providerId: 'github', interactionMode: 'redirect' } as const;
  await assert.rejects(authorizeConnector(github, async () => true, controller.signal), { name: 'AbortError' });
  assert.equal(assign.mock.callCount(), 0);
});
