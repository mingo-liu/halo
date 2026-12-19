import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { FigmaOAuth, figmaCallbackPath, figmaScopes } from '../apps/server/connectors/auth/figma-oauth.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { connectorWriteDigest } from '../apps/server/connectors/mcp-bridge.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView, run, runView, schedule, thread } from '../packages/contracts/index.ts';

const origin = 'http://127.0.0.1:8788';
const oauth = {
  clientId: 'figma-fixture-client',
  clientSecret: 'figma-fixture-client-secret',
  callbackUrl: `${origin}${figmaCallbackPath}`,
};
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };
const token = {
  user_id_string: 'figma-user-42',
  access_token: 'figu_fixture_access_token',
  expires_in: 7776000,
  refresh_token: 'figr_fixture_refresh_token',
  token_type: 'bearer',
};
const secrets = /figma-fixture-client-secret|figu_fixture|figr_fixture/;

test('Figma OAuth configuration requires both credentials and a secure or loopback callback origin', () => {
  assert.equal(readConfig({ HALO_DEMO: '1' }).figma, undefined);
  assert.equal(readConfig({ HALO_DEMO: '1', FIGMA_CLIENT_ID: '', FIGMA_CLIENT_SECRET: '' }).figma, undefined);
  const env = { HALO_DEMO: '1', FIGMA_CLIENT_ID: oauth.clientId, FIGMA_CLIENT_SECRET: oauth.clientSecret };
  assert.deepEqual(readConfig(env).figma, oauth);
  assert.equal(
    readConfig({ ...env, HALO_ORIGIN: 'https://halo.example.com' }).figma?.callbackUrl,
    `https://halo.example.com${figmaCallbackPath}`,
  );
  assert.throws(() => readConfig({ ...env, FIGMA_CLIENT_SECRET: '' }));
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://halo.example.com' }));
});

test('Figma OAuth binds state cookie, uses granular scopes, encrypts credentials, and survives reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-oauth-'));
  let store = new Store(join(directory, 'app.sqlite'));
  let connectors = new ConnectorManager(store, directory, { figma: oauth, origin });
  const other = connectors.beginAuthorize('figma', origin);
  const authorization = connectors.beginAuthorize('figma', origin);
  assert.equal(authorization.kind, 'redirect');
  const url = new URL(authorization.url);
  const state = url.searchParams.get('state');
  assert.ok(state);
  assert.equal(url.origin, 'https://www.figma.com');
  assert.equal(url.pathname, '/oauth');
  assert.equal(url.searchParams.get('client_id'), oauth.clientId);
  assert.equal(url.searchParams.get('redirect_uri'), oauth.callbackUrl);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const challenge = url.searchParams.get('code_challenge');
  assert.ok(challenge);
  assert.equal(url.searchParams.has('code_verifier'), false);
  assert.notEqual(new URL(other.url).searchParams.get('code_challenge'), challenge);
  assert.equal(url.searchParams.get('scope'), figmaScopes.join(' '));
  assert.match(authorization.cookie, /^halo_figma_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
  assert.doesNotMatch(authorization.url, secrets);
  const cookie = authorization.cookie.split(';')[0];
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://api.figma.com/v1/oauth/token') {
      exchanges += 1;
      assert.equal(options?.method, 'POST');
      assert.equal(options?.redirect, 'error');
      const form = new URLSearchParams(String(options?.body));
      assert.equal(form.get('client_id'), oauth.clientId);
      assert.equal(form.get('client_secret'), oauth.clientSecret);
      const verifier = form.get('code_verifier');
      assert.ok(verifier);
      assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(authorization.url.includes(verifier), false);
      assert.equal(authorization.cookie.includes(verifier), false);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
      assert.equal(form.get('code'), 'figma-auth-code');
      assert.equal(form.get('redirect_uri'), oauth.callbackUrl);
      assert.equal(form.get('grant_type'), 'authorization_code');
      return Response.json(token);
    }
    assert.equal(input, 'https://api.figma.com/v1/me');
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${token.access_token}`);
    return Response.json({ id: 'figma-user-42', handle: 'Design Lead', email: 'designer@example.com' });
  });
  try {
    await assert.rejects(connectors.completeFigmaAuthorization({ state, code: 'figma-auth-code' }, undefined), /校验失败/);
    await assert.rejects(connectors.completeFigmaAuthorization({ state: 'x'.repeat(43), code: 'figma-auth-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 0);
    await connectors.completeFigmaAuthorization({ state, code: 'figma-auth-code' }, cookie);
    assert.equal(exchanges, 1);
    const view = connectors.view('figma');
    assert.equal(view.connection.status, 'connected');
    if (view.connection.status === 'connected') assert.equal(view.connection.accountLabel, 'Design Lead');
    assert.equal(view.supportsTokenAuth, false);
    assert.equal(view.interactionMode, 'redirect');
    assert.equal(view.category, 'design');
    assert.doesNotMatch(JSON.stringify(view), secrets);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('figma')), secrets);
    await assert.rejects(connectors.completeFigmaAuthorization({ state, code: 'figma-auth-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 1);

    await connectors.close();
    store.close();
    store = new Store(join(directory, 'app.sqlite'));
    connectors = new ConnectorManager(store, directory, { figma: oauth, origin });
    assert.equal((await connectors.check('figma')).connection.status, 'connected');

    const secure = new FigmaOAuth({ ...oauth, callbackUrl: `https://halo.example.com${figmaCallbackPath}` });
    assert.match(secure.begin(1).cookie, /^__Host-halo_figma_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Figma OAuth rejects denial, expiry, malformed responses, and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-errors-'));
  const store = new Store(':memory:');
  const connectors = new ConnectorManager(store, directory, { figma: oauth, origin });
  let requests = 0;
  let failToken = true;
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    requests += 1;
    if (failToken) return Response.json({ error: 'invalid_grant', message: oauth.clientSecret }, { status: 400 });
    return input === 'https://api.figma.com/v1/oauth/token'
      ? Response.json(token)
      : Response.json({ id: 'figma-user-42', email: 'designer@example.com' });
  });
  const begin = () => {
    const value = connectors.beginAuthorize('figma', origin);
    return { state: new URL(value.url).searchParams.get('state'), cookie: value.cookie.split(';')[0] };
  };
  try {
    const denied = begin();
    await assert.rejects(connectors.completeFigmaAuthorization({ state: denied.state, error: 'access_denied' }, denied.cookie), /已取消/);
    assert.equal(requests, 0);

    const expired = begin();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
    await assert.rejects(connectors.completeFigmaAuthorization({ state: expired.state, code: 'fixture' }, expired.cookie), /已过期/);
    t.mock.timers.reset();

    const invalid = begin();
    await assert.rejects(connectors.completeFigmaAuthorization({ state: invalid.state, code: 'fixture' }, invalid.cookie), /授权已失效/);
    assert.equal(requests, 1);

    failToken = false;
    const cancelled = begin();
    const completion = connectors.completeFigmaAuthorization({ state: cancelled.state, code: 'fixture' }, cancelled.cookie);
    connectors.disconnectService('figma');
    await assert.rejects(completion, /取代/);
    assert.equal(connectors.view('figma').connection.status, 'disconnected');
  } finally {
    t.mock.timers.reset();
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Figma refresh deduplicates concurrent readers, keeps existing refresh token, and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-refresh-'));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  let connectors = new ConnectorManager(store, directory, { figma: oauth, origin });
  let refreshes = 0;
  let refreshResponse = Promise.resolve(Response.json({
    access_token: 'figu_fixture_refreshed',
    expires_in: 3600,
  }));
  let failRefresh = false;

  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://api.figma.com/v1/oauth/token') {
      const form = new URLSearchParams(String(options?.body));
      if (form.get('grant_type') === 'refresh_token') {
        refreshes += 1;
        assert.equal(form.has('code_verifier'), false);
        assert.equal(form.get('refresh_token'), token.refresh_token);
        return failRefresh ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : refreshResponse;
      }
      return Response.json({ ...token, expires_in: 1 });
    }
    return Response.json({ id: 'figma-user-42', handle: 'Design Lead' });
  });

  try {
    const auth = connectors.beginAuthorize('figma', origin);
    await connectors.completeFigmaAuthorization(
      { state: new URL(auth.url).searchParams.get('state'), code: 'fixture' },
      auth.cookie.split(';')[0],
    );
    const previous = store.connectors.getAccount('figma')?.encryptedCredential;
    await connectors.close();
    store.close();
    store = new Store(path);
    connectors = new ConnectorManager(store, directory, { figma: oauth, origin });

    await Promise.all([connectors.check('figma'), connectors.check('figma')]);
    assert.equal(refreshes, 1);
    assert.notEqual(store.connectors.getAccount('figma')?.encryptedCredential, previous);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('figma')), secrets);

    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
    failRefresh = true;
    await assert.rejects(connectors.check('figma'), /授权已失效/);
    assert.equal(connectors.view('figma').connection.status, 'error');

    failRefresh = false;
    let finish: (response: Response) => void = () => { throw new Error('Refresh not started'); };
    refreshResponse = new Promise((resolve) => { finish = resolve; });
    const refreshing = connectors.check('figma');
    connectors.disconnectService('figma');
    finish(Response.json({ access_token: 'figu_fixture_after_disconnect', expires_in: 3600 }));
    await assert.rejects(refreshing, /连接已更改/);
    assert.equal(connectors.view('figma').connection.status, 'disconnected');
  } finally {
    t.mock.timers.reset();
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Figma MCP server summarizes large files/nodes, lists comments, exports images, posts comments, and handles 429', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-mcp-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { figma: oauth, origin });
  let rateLimited = false;
  let lastPostBody: unknown;
  const requestedPaths: string[] = [];

  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === 'https://api.figma.com/v1/oauth/token') return Response.json(token);
    if (url.pathname === '/v1/me') return Response.json({ id: 'figma-user-42', handle: 'Design Lead' });
    requestedPaths.push(url.pathname + url.search);
    if (rateLimited) return Response.json({ status: 429, err: 'Rate limit exceeded' }, { status: 429 });

    if (url.pathname === '/v1/files/fileKey123') {
      const manyChildren = Array.from({ length: 45 }, (_, index) => ({
        id: `1:${index + 1}`,
        name: `Frame ${index + 1}`,
        type: 'FRAME',
        visible: index !== 1,
        absoluteBoundingBox: { x: 0, y: index * 100, width: 320.1234, height: 80.5 },
        layoutMode: 'HORIZONTAL',
        itemSpacing: 12,
        paddingTop: 8,
        paddingRight: 16,
        paddingBottom: 8,
        paddingLeft: 16,
        fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 } }, { type: 'SOLID', visible: false, color: { r: 0, g: 0, b: 0, a: 1 } }],
        strokes: [{ type: 'SOLID', color: { r: 0, g: 0.5, b: 1, a: 0.5 } }],
        strokeWeight: 2,
        hugeInternalBlob: 'x'.repeat(50_000),
        children: [{ id: `2:${index + 1}`, name: 'Nested', type: 'TEXT', characters: 'A'.repeat(700) }],
      }));
      return Response.json({
        name: 'Design System',
        lastModified: '2026-12-16T10:00:00Z',
        version: '98765',
        editorType: 'figma',
        document: {
          id: '0:0',
          name: 'Document',
          type: 'DOCUMENT',
          children: [{ id: '0:1', name: 'Page 1', type: 'CANVAS', children: manyChildren }],
        },
      });
    }

    if (url.pathname === '/v1/files/fileKey123/nodes') {
      return Response.json({
        name: 'Design System',
        lastModified: '2026-12-16T10:00:00Z',
        version: '98765',
        nodes: {
          '1:1': {
            document: {
              id: '1:1',
              name: 'Hero Header',
              type: 'FRAME',
              absoluteBoundingBox: { x: 10, y: 20, width: 1200, height: 400 },
              layoutMode: 'VERTICAL',
              itemSpacing: 16,
              children: [
                {
                  id: '1:2',
                  name: 'Title',
                  type: 'TEXT',
                  characters: 'Welcome to Halo',
                  style: { fontFamily: 'Inter', fontWeight: 600, fontSize: 32, lineHeightPx: 40 },
                  fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.1, a: 1 } }],
                },
              ],
            },
          },
        },
      });
    }

    if (url.pathname === '/v1/files/fileKey123/comments' && options?.method === 'POST') {
      lastPostBody = JSON.parse(String(options.body));
      return Response.json({
        id: 'comment-999',
        parent_id: 'comment-1',
        user: { id: 'figma-user-42', handle: 'Design Lead' },
        message: 'Updated spacing looks clean',
        created_at: '2026-12-17T04:00:00Z',
        client_meta: { node_id: '1:1' },
      });
    }

    if (url.pathname === '/v1/files/fileKey123/comments') {
      return Response.json({
        comments: Array.from({ length: 55 }, (_, i) => ({
          id: `c-${i + 1}`,
          parent_id: i === 1 ? 'c-1' : '',
          user: { id: `u-${i}`, handle: `Reviewer ${i}` },
          message: i === 0 ? 'm'.repeat(2500) : `Comment ${i + 1}`,
          created_at: '2026-12-16T09:00:00Z',
          resolved_at: i === 2 ? '2026-12-16T12:00:00Z' : null,
          client_meta: i === 0 ? { node_id: '1:1' } : null,
        })),
      });
    }

    if (url.pathname === '/v1/images/fileKey123') {
      return Response.json({
        err: null,
        images: { '1:1': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/node-1-1.png' },
      });
    }

    throw new Error(`Unexpected URL: ${url.href}`);
  });

  try {
    const auth = connectors.beginAuthorize('figma', origin);
    await connectors.completeFigmaAuthorization(
      { state: new URL(auth.url).searchParams.get('state'), code: 'fixture' },
      auth.cookie.split(';')[0],
    );

    const summaryText = await connectors.callTool('figma', 'get_file_summary', { fileKey: 'fileKey123', depth: 2 });
    assert.doesNotMatch(summaryText, /hugeInternalBlob/);
    const summary = JSON.parse(summaryText) as {
      name: string;
      truncated: boolean;
      pages: { childCount: number; children: { id: string; visible: boolean; fills: { color: string }[]; strokes: { color: string }[]; layout: { mode: string; gap: number } }[]; truncatedChildren: number }[];
    };
    assert.equal(summary.name, 'Design System');
    assert.equal(summary.truncated, true);
    assert.equal(summary.pages[0]?.childCount, 45);
    assert.equal(summary.pages[0]?.children.length, 30);
    assert.equal(summary.pages[0]?.truncatedChildren, 15);
    assert.equal(summary.pages[0]?.children[0]?.fills[0]?.color, '#ff0000');
    assert.equal(summary.pages[0]?.children[0]?.fills.length, 1);
    assert.equal(summary.pages[0]?.children[0]?.layout.mode, 'HORIZONTAL');
    assert.equal(summary.pages[0]?.children[0]?.layout.gap, 12);
    assert.equal(summary.pages[0]?.children[1]?.visible, false);

    // Supports hyphenated URL nodeId lookup ('1-1' matches '1:1' returned by Figma)
    const nodeResult = JSON.parse(await connectors.callTool('figma', 'get_node', { fileKey: 'fileKey123', nodeId: '1-1', depth: 3 })) as {
      node: { id: string; children: { characters: string; textStyle: { fontFamily: string; fontSize: number } }[] };
    };
    assert.equal(nodeResult.node.id, '1:1');
    assert.equal(nodeResult.node.children[0]?.characters, 'Welcome to Halo');
    assert.equal(nodeResult.node.children[0]?.textStyle.fontFamily, 'Inter');
    assert.equal(nodeResult.node.children[0]?.textStyle.fontSize, 32);

    const commentsResult = JSON.parse(await connectors.callTool('figma', 'list_comments', { fileKey: 'fileKey123' })) as {
      total: number;
      truncated: boolean;
      items: { id: string; message: string; truncated: boolean; nodeId: string | null; resolvedAt: string | null }[];
    };
    assert.equal(commentsResult.total, 55);
    assert.equal(commentsResult.truncated, true);
    assert.equal(commentsResult.items.length, 50);
    assert.equal(commentsResult.items[0]?.truncated, true);
    assert.equal(commentsResult.items[0]?.message.length, 2000);
    assert.equal(commentsResult.items[0]?.nodeId, '1:1');
    assert.equal(commentsResult.items[2]?.resolvedAt, '2026-12-16T12:00:00Z');

    const imageResult = JSON.parse(await connectors.callTool('figma', 'export_node_image', {
      fileKey: 'fileKey123',
      nodeId: '1-1',
      format: 'png',
      scale: 2,
    })) as { imageUrl: string; format: string; scale: number };
    assert.equal(imageResult.format, 'png');
    assert.equal(imageResult.scale, 2);
    assert.match(imageResult.imageUrl, /node-1-1\.png$/);

    const posted = JSON.parse(await connectors.callTool('figma', 'post_comment', {
      fileKey: 'fileKey123',
      message: 'Updated spacing looks clean',
      nodeId: '1:1',
      commentId: 'comment-1',
    })) as { id: string; resource: string };
    assert.equal(posted.resource, 'comment_created');
    assert.equal(posted.id, 'comment-999');
    assert.deepEqual(lastPostBody, {
      message: 'Updated spacing looks clean',
      comment_id: 'comment-1',
      client_meta: { node_id: '1:1', node_offset: { x: 0, y: 0 } },
    });

    // Reject path traversal before calling fetch
    const beforeInvalid = requestedPaths.length;
    await assert.rejects(connectors.callTool('figma', 'get_file_summary', { fileKey: '../secret' }));
    assert.equal(requestedPaths.length, beforeInvalid);

    // Rate-limit 429 handling
    rateLimited = true;
    await assert.rejects(connectors.callTool('figma', 'list_comments', { fileKey: 'fileKey123' }), /过于频繁/);
    assert.equal(connectors.view('figma').connection.status, 'connected');
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Figma HTTP routes handle authorize, callback redirects, check, disconnect, and reject token auth', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-routes-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });

  const server = await createServer(readConfig({
    HALO_DEMO: '1',
    HALO_DATA_DIR: directory,
    FIGMA_CLIENT_ID: oauth.clientId,
    FIGMA_CLIENT_SECRET: oauth.clientSecret,
  }));

  t.mock.method(globalThis, 'fetch', async (input: unknown) => (
    input === 'https://api.figma.com/v1/oauth/token'
      ? Response.json(token)
      : Response.json({ id: 'figma-user-42', handle: 'Design Lead' })
  ));

  try {
    const initial = connectorView.parse((await server.inject({ url: '/api/connectors/figma' })).json());
    assert.equal(initial.configured, true);
    assert.equal(initial.supportsTokenAuth, false);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/connectors/figma/token', headers, payload: { token: 'manual' } })).statusCode, 400);

    const start = await server.inject({ method: 'POST', url: '/api/connectors/figma/authorize', headers });
    assert.equal(start.statusCode, 200);
    const parsedStart = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsedStart.kind, 'redirect');
    const state = new URL(parsedStart.url).searchParams.get('state');
    const cookie = start.cookies[0];
    assert.ok(cookie);

    const callback = `${figmaCallbackPath}?code=figma-code&state=${state}`;
    assert.equal((await server.inject({ url: callback })).headers.location, '/settings?section=connectors&figma=expired');

    const completed = await server.inject({ url: callback, cookies: { [cookie.name]: cookie.value } });
    assert.equal(completed.statusCode, 303);
    assert.equal(completed.headers.location, '/settings?section=connectors&figma=connected');
    assert.match(String(completed.headers['set-cookie']), /Max-Age=0/);
    assert.doesNotMatch(completed.body + JSON.stringify(completed.headers), secrets);

    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/figma/check', headers })).statusCode, 200);

    const another = await server.inject({ method: 'POST', url: '/api/connectors/figma/authorize', headers });
    const nextCookie = another.cookies[0];
    assert.ok(nextCookie);
    const nextState = new URL(connectorAuthorizeResponse.parse(another.json()).url).searchParams.get('state');
    const denied = await server.inject({
      url: `${figmaCallbackPath}?error=access_denied&state=${nextState}`,
      cookies: { [nextCookie.name]: nextCookie.value },
    });
    assert.equal(denied.headers.location, '/settings?section=connectors&figma=denied');

    const disconnected = await server.inject({ method: 'DELETE', url: '/api/connectors/figma', headers });
    assert.equal(disconnected.statusCode, 200);
    assert.equal(connectorView.parse(disconnected.json()).connection.status, 'disconnected');
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('figma__post_comment enforces mandatory one-shot write approval even when policy is allow, respects deny, and blocks scheduled runs', { timeout: 25_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-figma-write-gate-'));
  const originalFetch = globalThis.fetch;
  let postCommentCalls = 0;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== 'api.figma.com') return originalFetch(input, options);
    if (url.pathname === '/v1/oauth/token') return Response.json(token);
    if (url.pathname === '/v1/me') return Response.json({ id: 'figma-user-42', handle: 'Design Lead' });
    if (url.pathname === '/v1/files/fileKey123/comments' && options?.method === 'POST') {
      postCommentCalls += 1;
      return Response.json({
        id: `comment-${postCommentCalls}`,
        user: { id: 'figma-user-42', handle: 'Design Lead' },
        message: 'Approved comment',
        created_at: '2026-12-17T04:00:00Z',
        client_meta: { node_id: '1:1' },
      });
    }
    if (url.pathname === '/v1/files/fileKey123') {
      return Response.json({
        name: 'Design System',
        lastModified: '2026-12-16T10:00:00Z',
        version: '1',
        document: { id: '0:0', name: 'Document', type: 'DOCUMENT', children: [] },
      });
    }
    throw new Error(`Unexpected Figma request: ${url.href}`);
  });

  const offeredToolsByPrompt = new Map<string, string[]>();
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = z.object({
      messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
      tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
    }).parse(JSON.parse(input));
    const userMessage = String(body.messages.find((m) => m.role === 'user')?.content ?? '');
    if (body.tools) offeredToolsByPrompt.set(userMessage, body.tools.map((tool) => tool.function.name));

    const toolMessages = body.messages.filter((message) => message.role === 'tool').length;
    let delta: Record<string, unknown>;
    let finishReason: 'stop' | 'tool_calls' = 'stop';

    if (toolMessages === 0) {
      finishReason = 'tool_calls';
      delta = {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'figma-write-call',
          type: 'function',
          function: {
            name: 'figma__post_comment',
            arguments: JSON.stringify({ fileKey: 'fileKey123', nodeId: '1:1', message: 'Approved comment' }),
          },
        }],
      };
    } else {
      delta = { role: 'assistant', content: '处理完成。' };
    }

    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({
      id: 'chat-figma',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + '\n\ndata: [DONE]\n\n');
  });

  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');

  const server = await createServer(readConfig({
    HALO_DATA_DIR: join(directory, 'data'),
    HALO_WORKSPACE_DIR: join(directory, 'workspace'),
    FIGMA_CLIENT_ID: oauth.clientId,
    FIGMA_CLIENT_SECRET: oauth.clientSecret,
  }));
  await configureModel(server, {
    model: 'fixture',
    api: 'chat-completions',
    apiKey: 'model-key',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
  });

  async function waitFor(id: string, predicate: (view: ReturnType<typeof runView.parse>) => boolean) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', `Run failed: ${view.run.error} (${view.run.lastErrorCode})`);
      if (predicate(view)) return view;
      await setTimeout(50);
    }
    throw new Error('Run did not reach expected state');
  }

  try {
    // Connect Figma via OAuth
    const authStart = await server.inject({ method: 'POST', url: '/api/connectors/figma/authorize', headers });
    const state = new URL(connectorAuthorizeResponse.parse(authStart.json()).url).searchParams.get('state');
    const cookie = authStart.cookies[0]!;
    assert.equal(
      (await server.inject({ url: `${figmaCallbackPath}?code=figma-code&state=${state}`, cookies: { [cookie.name]: cookie.value } })).statusCode,
      303,
    );

    // Set Figma permission policy to 'allow' — write tool MUST STILL require explicit one-shot approval!
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { figma: 'allow' } })).statusCode, 200);

    const createdThread = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Figma 评论审批' } })).json());
    const writeRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${createdThread.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: '请在 Figma 发表评论' },
    })).json());

    const parked = await waitFor(writeRun.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal(parked.run.status, 'waiting_approval');
    assert.equal(postCommentCalls, 0);
    const request = parked.accessRequests[0];
    assert.ok(request);
    assert.equal(request.group, 'figma');
    assert.equal(request.tool, 'figma__post_comment');

    // Approve once -> executes once and transitions to applied
    assert.equal((await server.inject({
      method: 'POST',
      url: `/api/access-requests/${request.id}/decision`,
      headers,
      payload: { decision: 'approved' },
    })).statusCode, 200);

    const succeeded = await waitFor(writeRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(postCommentCalls, 1);
    assert.equal(succeeded.accessRequests[0]?.status, 'applied');
    assert.ok(succeeded.items.some((item) => item.kind === 'tool' && item.name === 'figma__post_comment' && item.state === 'done'));

    // Verify claimAccess is strictly one-shot in Store
    const storeCheck = new Store(':memory:');
    try {
      const dummyRun = storeCheck.createRun({ prompt: 'claim test', requestKey: randomUUID(), trigger: 'manual' });
      storeCheck.dispatchAttempt(storeCheck.createAttempt(dummyRun.id, 0), 1);
      const digest = connectorWriteDigest({ id: dummyRun.id, revision: 1 }, 'call-1', 'figma__post_comment', { fileKey: 'abc', message: 'hi' }, 'rev-1');
      const createdReq = storeCheck.createAccessRequest({
        runId: dummyRun.id,
        taskId: 99,
        group: 'figma',
        tool: 'figma__post_comment',
        scope: '{}',
        digest,
        expiresAt: Date.now() + 60_000,
      });
      storeCheck.decideAccessRequest(createdReq.id, 'approved');
      assert.equal(storeCheck.claimAccess(99, 'figma', 'wrong-digest'), false);
      assert.equal(storeCheck.claimAccess(99, 'figma', digest), true);
      assert.equal(storeCheck.claimAccess(99, 'figma', digest), false);
    } finally {
      storeCheck.close();
    }

    // Set Figma permission to 'deny' -> blocks write tool without approval request
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { figma: 'deny' } })).statusCode, 200);
    const deniedThread = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Figma 禁止测试' } })).json());
    const deniedRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${deniedThread.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: '再次在 Figma 发表评论' },
    })).json());
    const deniedView = await waitFor(deniedRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(postCommentCalls, 1);
    assert.equal(deniedView.accessRequests.length, 0);
    assert.ok(deniedView.items.some((item) => item.kind === 'tool' && item.name === 'figma__post_comment' && item.state === 'error'));

    // Scheduled / trial run blocks external write tools in beforeTool
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { figma: 'allow' } })).statusCode, 200);
    const createdSchedule = schedule.parse((await server.inject({
      method: 'POST',
      url: '/api/schedules',
      headers,
      payload: { title: '定时 Figma', prompt: '定时发表评论', time: '09:00', period: { kind: 'daily' }, timezone: 'Asia/Singapore', enabled: false },
    })).json());
    const trialRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/schedules/${createdSchedule.id}/runs`,
      headers,
      payload: { key: randomUUID() },
    })).json());
    const trialDone = await waitFor(trialRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(trialDone.accessRequests.length, 0);
    const blockedTool = trialDone.items.find((item) => item.kind === 'tool' && item.name === 'figma__post_comment');
    assert.equal(blockedTool?.kind, 'tool');
    assert.equal(blockedTool?.state, 'error');
    assert.match(blockedTool?.text ?? '', /只有用户发起的主对话可以执行外部写入操作/);
    assert.equal(postCommentCalls, 1);
  } finally {
    await server.close();
    fixture.close();
    await rm(directory, { recursive: true, force: true });
  }
});
