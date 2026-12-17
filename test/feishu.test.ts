import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { FeishuOAuth, feishuCallbackPath, feishuScopes } from '../apps/server/connectors/auth/feishu-oauth.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { HttpError } from '../apps/server/errors.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorAuthorizeResponse, connectorView, run, runView, schedule, thread } from '../packages/contracts/index.ts';
import type { RunView } from '../packages/contracts/index.ts';
import { configureModel } from './fixtures/model-settings.ts';

const origin = 'http://127.0.0.1:8788';
const feishuConfig = {
  appId: 'cli_fixture_feishu_app',
  appSecret: 'fixture_feishu_app_secret',
  callbackUrl: `${origin}${feishuCallbackPath}`,
};
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };
const tokenPayload = {
  code: 0,
  access_token: 'u-fixture_access_token_1',
  expires_in: 7200,
  refresh_token: 'ur-fixture_refresh_token_1',
  refresh_token_expires_in: 604800,
  scope: feishuScopes.join(' '),
};
const secrets = /fixture_feishu_app_secret|u-fixture_access_token|ur-fixture_refresh_token/;

test('Feishu OAuth config requires appId + appSecret pair and HTTPS or loopback HTTP callback', () => {
  assert.equal(readConfig({ HALO_DEMO: '1' }).feishu, undefined);
  assert.equal(readConfig({ HALO_DEMO: '1', FEISHU_APP_ID: '', FEISHU_APP_SECRET: '' }).feishu, undefined);
  const env = { HALO_DEMO: '1', FEISHU_APP_ID: feishuConfig.appId, FEISHU_APP_SECRET: feishuConfig.appSecret };
  assert.deepEqual(readConfig(env).feishu, feishuConfig);
  assert.equal(
    readConfig({ ...env, HALO_ORIGIN: 'https://halo.example.com' }).feishu?.callbackUrl,
    `https://halo.example.com${feishuCallbackPath}`,
  );
  assert.equal(
    readConfig({ ...env, HALO_ORIGIN: 'http://localhost:8788' }).feishu?.callbackUrl,
    `http://localhost:8788${feishuCallbackPath}`,
  );
  assert.throws(() => readConfig({ ...env, FEISHU_APP_SECRET: '' }));
  assert.throws(() => readConfig({ ...env, FEISHU_APP_ID: '' }));
  assert.throws(() => readConfig({ ...env, HALO_ORIGIN: 'http://halo.example.com' }));
});

test('Feishu OAuth 2.0 PKCE flow binds state cookie, handles both v2 token shapes, encrypts credentials, and survives reopen', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-feishu-oauth-'));
  let store = new Store(join(directory, 'app.sqlite'));
  let connectors = new ConnectorManager(store, directory, { feishu: feishuConfig, origin });
  const authorization = connectors.beginAuthorize('feishu', origin);
  assert.equal(authorization.kind, 'redirect');
  const url = new URL(authorization.url);
  const state = url.searchParams.get('state');
  assert.ok(state);
  assert.equal(url.origin, 'https://accounts.feishu.cn');
  assert.equal(url.pathname, '/open-apis/authen/v1/authorize');
  assert.equal(url.searchParams.get('client_id'), feishuConfig.appId);
  assert.equal(url.searchParams.get('redirect_uri'), feishuConfig.callbackUrl);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), feishuScopes.join(' '));
  assert.match(authorization.cookie, /halo_feishu_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600/);
  assert.doesNotMatch(authorization.url, secrets);

  const cookie = authorization.cookie.split(';')[0];
  let exchanges = 0;
  let useNestedTokenData = false;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
      exchanges += 1;
      assert.equal(options?.method, 'POST');
      assert.equal(options?.redirect, 'error');
      const body = JSON.parse(String(options?.body)) as Record<string, string>;
      assert.equal(body.grant_type, 'authorization_code');
      assert.equal(body.client_id, feishuConfig.appId);
      assert.equal(body.client_secret, feishuConfig.appSecret);
      assert.equal(body.code, 'feishu-code');
      assert.equal(body.redirect_uri, feishuConfig.callbackUrl);
      if (exchanges === 1) {
        assert.equal(
          createHash('sha256').update(body.code_verifier ?? '').digest('base64url'),
          url.searchParams.get('code_challenge'),
        );
      }
      if (useNestedTokenData) {
        return Response.json({
          code: 0,
          data: {
            access_token: 'u-fixture_access_token_nested',
            expires_in: 7200,
            refresh_token: 'ur-fixture_refresh_token_nested',
            refresh_expires_in: 604800,
            scope: feishuScopes.join(' '),
          },
        });
      }
      return Response.json(tokenPayload);
    }
    assert.equal(input, 'https://open.feishu.cn/open-apis/authen/v1/user_info');
    return Response.json({
      code: 0,
      data: useNestedTokenData
        ? { open_id: 'ou_fallback_only', en_name: 'Alice Eng' }
        : { open_id: 'ou_fixture_user', name: '张三', email: 'zhangsan@example.com' },
    });
  });

  try {
    await assert.rejects(connectors.completeFeishuAuthorization({ state, code: 'feishu-code' }, undefined), /校验失败/);
    await assert.rejects(connectors.completeFeishuAuthorization({ state: 'x'.repeat(43), code: 'feishu-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 0);

    await connectors.completeFeishuAuthorization({ state, code: 'feishu-code' }, cookie);
    assert.equal(exchanges, 1);
    const view = connectors.view('feishu');
    assert.equal(view.connection.status, 'connected');
    if (view.connection.status === 'connected') assert.equal(view.connection.accountLabel, '张三');
    assert.doesNotMatch(JSON.stringify(view), secrets);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('feishu')), secrets);
    assert.equal((await stat(join(directory, 'connector.key'))).mode & 0o777, 0o600);

    // State is single-use.
    await assert.rejects(connectors.completeFeishuAuthorization({ state, code: 'feishu-code' }, cookie), /校验失败/);
    assert.equal(exchanges, 1);

    // Reopen from disk and verify persisted encrypted credentials work.
    await connectors.close();
    store.close();
    store = new Store(join(directory, 'app.sqlite'));
    connectors = new ConnectorManager(store, directory, { feishu: feishuConfig, origin });
    assert.equal((await connectors.check('feishu')).connection.status, 'connected');

    // Also verify data-wrapped token response & en_name fallback.
    useNestedTokenData = true;
    const second = connectors.beginAuthorize('feishu', origin);
    const secondState = new URL(second.url).searchParams.get('state');
    await connectors.completeFeishuAuthorization({ state: secondState, code: 'feishu-code' }, second.cookie.split(';')[0]);
    const secondView = connectors.view('feishu');
    assert.equal(secondView.connection.status, 'connected');
    if (secondView.connection.status === 'connected') assert.equal(secondView.connection.accountLabel, 'Alice Eng');

    // HTTPS callback uses __Host- cookie prefix with Secure flag.
    const secure = new FeishuOAuth({ ...feishuConfig, callbackUrl: `https://halo.example.com${feishuCallbackPath}` });
    assert.match(secure.begin(1).cookie, /^__Host-halo_feishu_oauth=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Feishu single-use refresh token rotates immediately with single-flight dedup and disconnect wins in flight', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-feishu-refresh-'));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  let connectors = new ConnectorManager(store, directory, { feishu: feishuConfig, origin });

  let refreshCount = 0;
  let refreshResponse = Promise.resolve(Response.json({
    code: 0,
    access_token: 'u-fixture_access_token_2',
    expires_in: 7200,
    refresh_token: 'ur-fixture_refresh_token_2',
    refresh_token_expires_in: 604800,
  }));
  let failRefresh = false;

  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    if (input === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') {
      const body = JSON.parse(String(options?.body)) as Record<string, string>;
      if (body.grant_type === 'refresh_token') {
        refreshCount += 1;
        // First refresh must use token_1; later refreshes must use rotated token_2!
        assert.equal(body.refresh_token, refreshCount === 1 ? 'ur-fixture_refresh_token_1' : 'ur-fixture_refresh_token_2');
        return failRefresh
          ? Response.json({ code: 20037, error: 'invalid_grant' }, { status: 400 })
          : refreshResponse;
      }
      // Initial exchange returns an almost-expired access token to trigger refresh.
      return Response.json({ ...tokenPayload, expires_in: 1 });
    }
    assert.equal(input, 'https://open.feishu.cn/open-apis/authen/v1/user_info');
    return Response.json({ code: 0, data: { open_id: 'ou_refresh', name: '李四' } });
  });

  try {
    const auth = connectors.beginAuthorize('feishu', origin);
    await connectors.completeFeishuAuthorization(
      { state: new URL(auth.url).searchParams.get('state'), code: 'code-1' },
      auth.cookie.split(';')[0],
    );
    const beforeEncrypted = store.connectors.getAccount('feishu')?.encryptedCredential;
    await connectors.close();
    store.close();
    store = new Store(path);
    connectors = new ConnectorManager(store, directory, { feishu: feishuConfig, origin });

    // Two concurrent checks must trigger only ONE refresh call (single-flight dedup).
    await Promise.all([connectors.check('feishu'), connectors.check('feishu')]);
    assert.equal(refreshCount, 1);
    assert.notEqual(store.connectors.getAccount('feishu')?.encryptedCredential, beforeEncrypted);
    assert.doesNotMatch(JSON.stringify(store.connectors.getAccount('feishu')), secrets);

    // Advance past access_token lifetime: next refresh must use rotated refresh_token_2.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60 * 60_000 });
    failRefresh = true;
    await assert.rejects(connectors.check('feishu'), /飞书授权已失效/);
    assert.equal(refreshCount, 2);
    assert.equal(connectors.view('feishu').connection.status, 'error');

    // Disconnect while a refresh is in flight: disconnect wins and does not restore account.
    failRefresh = false;
    let finish: (response: Response) => void = () => { throw new Error('Refresh not started'); };
    refreshResponse = new Promise((resolve) => { finish = resolve; });
    const refreshing = connectors.check('feishu');
    connectors.disconnectService('feishu');
    finish(Response.json({
      code: 0,
      access_token: 'u-fixture_access_token_3',
      expires_in: 7200,
      refresh_token: 'ur-fixture_refresh_token_3',
      refresh_token_expires_in: 604800,
    }));
    await assert.rejects(refreshing, /连接已更改/);
    assert.equal(connectors.view('feishu').connection.status, 'disconnected');
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Feishu MCP server implements all read & write tools and maps Feishu error codes cleanly', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-feishu-tools-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { feishu: feishuConfig, origin });

  const longBody = 'A'.repeat(9000) + 'TAIL_MARKER';
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  let overrideResponse: Response | undefined;

  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    const url = String(input);
    const method = options?.method ?? 'GET';
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    calls.push({ method, url, body });
    if (overrideResponse) {
      const next = overrideResponse;
      overrideResponse = undefined;
      return next;
    }
    if (url === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') return Response.json(tokenPayload);
    if (url === 'https://open.feishu.cn/open-apis/authen/v1/user_info') {
      return Response.json({ code: 0, data: { open_id: 'ou_1', name: '王五' } });
    }
    if (url === 'https://open.feishu.cn/open-apis/suite/docs-api/search/object') {
      assert.equal(method, 'POST');
      return Response.json({
        code: 0,
        data: {
          docs_entities: [{
            docs_token: 'doxcn_doc_1',
            docs_type: 'docx',
            title: '季度复盘',
            url: 'https://example.feishu.cn/docx/doxcn_doc_1',
            owner_id: 'ou_1',
          }],
          has_more: true,
          total: 2,
        },
      });
    }
    if (url === 'https://open.feishu.cn/open-apis/docx/v1/documents/doxcn_doc_1') {
      return Response.json({
        code: 0,
        data: { document: { document_id: 'doxcn_doc_1', revision_id: 7, title: '季度复盘' } },
      });
    }
    if (url === 'https://open.feishu.cn/open-apis/docx/v1/documents/doxcn_doc_1/raw_content') {
      return Response.json({ code: 0, data: { content: longBody } });
    }
    if (url.startsWith('https://open.feishu.cn/open-apis/wiki/v2/spaces?')) {
      return Response.json({
        code: 0,
        data: {
          items: [{ space_id: '7001', name: '研发知识库', description: '内部文档', space_type: 'team', visibility: 'private' }],
          has_more: false,
        },
      });
    }
    if (url.startsWith('https://open.feishu.cn/open-apis/wiki/v2/spaces/7001/nodes?')) {
      return Response.json({
        code: 0,
        data: {
          items: [{ node_token: 'wikcn_1', obj_token: 'doxcn_doc_1', obj_type: 'docx', title: '架构文档', has_child: true }],
          page_token: 'next-node-page',
          has_more: true,
        },
      });
    }
    if (url.startsWith('https://open.feishu.cn/open-apis/im/v1/chats?')) {
      return Response.json({
        code: 0,
        data: {
          items: [{ chat_id: 'oc_chat_1', name: '项目讨论群', description: '日常沟通', owner_id: 'ou_1', chat_mode: 'group' }],
          has_more: false,
        },
      });
    }
    if (url.startsWith('https://open.feishu.cn/open-apis/im/v1/messages?container_id_type=chat')) {
      return Response.json({
        code: 0,
        data: {
          items: [{
            message_id: 'om_msg_1',
            msg_type: 'text',
            create_time: '1700000000000',
            sender: { id: 'ou_1', id_type: 'open_id', sender_type: 'user' },
            body: { content: JSON.stringify({ text: '大家好' }) },
          }],
          has_more: false,
        },
      });
    }
    if (url === 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id') {
      assert.equal(method, 'POST');
      assert.deepEqual(body, {
        receive_id: 'oc_chat_1',
        msg_type: 'text',
        content: JSON.stringify({ text: '已确认同步' }),
      });
      return Response.json({
        code: 0,
        data: { message_id: 'om_sent_1', chat_id: 'oc_chat_1', create_time: '1700000001000', msg_type: 'text' },
      });
    }
    throw new Error(`Unexpected URL: ${method} ${url}`);
  });

  try {
    // Disconnected tool calls fail closed.
    await assert.rejects(connectors.callTool('feishu', 'search_documents', { query: 'test' }), /请先在设置中连接飞书/);

    const auth = connectors.beginAuthorize('feishu', origin);
    await connectors.completeFeishuAuthorization(
      { state: new URL(auth.url).searchParams.get('state'), code: 'code-tools' },
      auth.cookie.split(';')[0],
    );

    const search = JSON.parse(await connectors.callTool('feishu', 'search_documents', { query: '季度', count: 5, offset: 0 })) as {
      items: Array<{ docs_token: string; title: string }>; nextOffset: number | null;
    };
    assert.equal(search.items[0]?.docs_token, 'doxcn_doc_1');
    assert.equal(search.nextOffset, 1);

    const docPage1 = JSON.parse(await connectors.callTool('feishu', 'get_document', { documentId: 'doxcn_doc_1', offset: 0 })) as {
      title: string; revisionId: number; text: string; totalCharacters: number; nextOffset: number | null;
    };
    assert.equal(docPage1.title, '季度复盘');
    assert.equal(docPage1.revisionId, 7);
    assert.equal(docPage1.text.length, 8000);
    assert.equal(docPage1.nextOffset, 8000);

    const docPage2 = JSON.parse(await connectors.callTool('feishu', 'get_document', { documentId: 'doxcn_doc_1', offset: 8000 })) as {
      text: string; nextOffset: number | null;
    };
    assert.match(docPage2.text, /TAIL_MARKER$/);
    assert.equal(docPage2.nextOffset, null);

    const spaces = JSON.parse(await connectors.callTool('feishu', 'list_wiki_spaces', { pageSize: 10 })) as {
      items: Array<{ spaceId: string; name: string }>;
    };
    assert.equal(spaces.items[0]?.spaceId, '7001');

    const nodes = JSON.parse(await connectors.callTool('feishu', 'list_wiki_nodes', {
      spaceId: '7001', parentNodeToken: 'wikcn_root', pageSize: 10,
    })) as { items: Array<{ nodeToken: string }>; nextPageToken: string | null };
    assert.equal(nodes.items[0]?.nodeToken, 'wikcn_1');
    assert.equal(nodes.nextPageToken, 'next-node-page');

    const chats = JSON.parse(await connectors.callTool('feishu', 'list_chats', { pageSize: 10 })) as {
      items: Array<{ chatId: string; name: string }>;
    };
    assert.equal(chats.items[0]?.chatId, 'oc_chat_1');

    const messages = JSON.parse(await connectors.callTool('feishu', 'list_messages', {
      chatId: 'oc_chat_1', startTime: '1700000000', endTime: '1700003600', pageSize: 10,
    })) as { items: Array<{ messageId: string; content: string }> };
    assert.equal(messages.items[0]?.messageId, 'om_msg_1');
    assert.match(messages.items[0]?.content ?? '', /大家好/);

    const sent = JSON.parse(await connectors.callTool('feishu', 'send_message', {
      receiveId: 'oc_chat_1', receiveIdType: 'chat_id', text: '已确认同步',
    })) as { messageId: string; receiveId: string };
    assert.equal(sent.messageId, 'om_sent_1');
    assert.equal(sent.receiveId, 'oc_chat_1');

    // Error code mapping checks (auth -> 401, permission -> 403, rate limit -> 429, unknown -> 502).
    for (const authCode of [99991663, 99991664, 99991668, 99991677]) {
      overrideResponse = Response.json({ code: authCode, msg: 'invalid token' });
      await assert.rejects(
        connectors.callTool('feishu', 'list_chats', {}),
        (error: unknown) => error instanceof HttpError && error.statusCode === 401,
      );
    }

    overrideResponse = Response.json({ code: 99991672, msg: 'no permission' });
    await assert.rejects(
      connectors.callTool('feishu', 'list_chats', {}),
      (error: unknown) => error instanceof HttpError && error.statusCode === 403,
    );

    overrideResponse = Response.json({ code: 99991400, msg: 'rate limited' }, { status: 429 });
    await assert.rejects(
      connectors.callTool('feishu', 'list_chats', {}),
      (error: unknown) => error instanceof HttpError && error.statusCode === 429,
    );

    overrideResponse = Response.json({ code: 123456, msg: 'internal error' });
    await assert.rejects(
      connectors.callTool('feishu', 'list_chats', {}),
      (error: unknown) => error instanceof HttpError && error.statusCode === 502,
    );

    // Invalid IDs fail validation without making any network calls.
    const countBefore = calls.length;
    await assert.rejects(connectors.callTool('feishu', 'get_document', { documentId: '../etc/passwd' }));
    assert.equal(calls.length, countBefore);

    // Check & disconnectProvider.
    assert.equal((await connectors.check('feishu')).connection.status, 'connected');
    await connectors.disconnectProvider('feishu');
    assert.equal(connectors.view('feishu').connection.status, 'disconnected');
  } finally {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Feishu HTTP OAuth callback routes redirect cleanly and enforce origin + cookie binding', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-feishu-routes-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });

  const server = await createServer(readConfig({
    HALO_DEMO: '1',
    HALO_DATA_DIR: directory,
    FEISHU_APP_ID: feishuConfig.appId,
    FEISHU_APP_SECRET: feishuConfig.appSecret,
  }));

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    fetchCalls += 1;
    if (input === 'https://open.feishu.cn/open-apis/authen/v2/oauth/token') return Response.json(tokenPayload);
    return Response.json({ code: 0, data: { open_id: 'ou_route', name: '赵六' } });
  });

  try {
    const view = connectorView.parse((await server.inject({ url: '/api/connectors/feishu' })).json());
    assert.equal(view.configured, true);
    assert.equal(view.interactionMode, 'redirect');
    assert.equal(view.supportsTokenAuth, false);

    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/feishu/authorize' })).statusCode, 403);
    assert.equal((await server.inject({ method: 'POST', url: '/api/connectors/feishu/authorize', headers: { 'x-halo-request': '1', host: 'localhost:8788' } })).statusCode, 400);

    const start = await server.inject({ method: 'POST', url: '/api/connectors/feishu/authorize', headers });
    assert.equal(start.statusCode, 200);
    const parsedStart = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsedStart.kind, 'redirect');
    const state = new URL(parsedStart.url).searchParams.get('state');
    const cookie = start.cookies[0];
    assert.ok(cookie);

    // Missing cookie -> expired redirect.
    const missingCookie = await server.inject({ url: `${feishuCallbackPath}?code=fixture&state=${state}` });
    assert.equal(missingCookie.statusCode, 303);
    assert.equal(missingCookie.headers.location, '/settings?section=connectors&feishu=expired');
    assert.equal(fetchCalls, 0);

    // Valid callback -> connected redirect and cleared cookie.
    const ok = await server.inject({
      url: `${feishuCallbackPath}?code=fixture&state=${state}`,
      cookies: { [cookie.name]: cookie.value },
    });
    assert.equal(ok.statusCode, 303);
    assert.equal(ok.headers.location, '/settings?section=connectors&feishu=connected');
    assert.match(String(ok.headers['set-cookie']), /Max-Age=0/);
    assert.doesNotMatch(ok.body + JSON.stringify(ok.headers), secrets);

    const connected = connectorView.parse((await server.inject({ url: '/api/connectors/feishu' })).json());
    assert.equal(connected.connection.status, 'connected');
    if (connected.connection.status === 'connected') assert.equal(connected.connection.accountLabel, '赵六');

    // Denied callback -> denied redirect without dropping existing connection.
    const retry = await server.inject({ method: 'POST', url: '/api/connectors/feishu/authorize', headers });
    const retryCookie = retry.cookies[0];
    assert.ok(retryCookie);
    const retryState = new URL(connectorAuthorizeResponse.parse(retry.json()).url).searchParams.get('state');
    const denied = await server.inject({
      url: `${feishuCallbackPath}?error=access_denied&state=${retryState}`,
      cookies: { [retryCookie.name]: retryCookie.value },
    });
    assert.equal(denied.headers.location, '/settings?section=connectors&feishu=denied');
    assert.equal(connectorView.parse((await server.inject({ url: '/api/connectors/feishu' })).json()).connection.status, 'connected');
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('feishu__send_message enforces mandatory one-shot approval even when read policy is allow, blocks deny and scheduled runs', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-feishu-write-gate-'));
  const originalFetch = globalThis.fetch;
  let sendCalls = 0;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== 'open.feishu.cn') return originalFetch(input, options);
    if (url.pathname === '/open-apis/authen/v2/oauth/token') return Response.json(tokenPayload);
    if (url.pathname === '/open-apis/authen/v1/user_info') {
      return Response.json({ code: 0, data: { open_id: 'ou_agent', name: '主用户' } });
    }
    if (url.pathname === '/open-apis/suite/docs-api/search/object') {
      return Response.json({
        code: 0,
        data: { docs_entities: [{ docs_token: 'doxcn_1', docs_type: 'docx', title: '机密规划' }], has_more: false },
      });
    }
    if (url.pathname === '/open-apis/im/v1/messages' && options?.method === 'POST') {
      sendCalls += 1;
      return Response.json({
        code: 0,
        data: { message_id: `om_sent_${sendCalls}`, chat_id: 'oc_group_1', create_time: '1700000001000', msg_type: 'text' },
      });
    }
    throw new Error(`Unexpected Feishu request: ${options?.method ?? 'GET'} ${url.href}`);
  });

  const modelInputs: string[] = [];
  const offeredByPrompt = new Map<string, string[]>();
  const modelServer = createModelServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    modelInputs.push(raw);
    const body = z.object({
      messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
      tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
    }).parse(JSON.parse(raw));
    const userMessage = [...body.messages].reverse().find((m) => m.role === 'user');
    const promptText = typeof userMessage?.content === 'string'
      ? userMessage.content
      : JSON.stringify(userMessage?.content ?? '');
    const offered = (body.tools ?? []).map((entry) => entry.function.name);
    offeredByPrompt.set(promptText, offered);

    const toolResults = body.messages.filter((m) => m.role === 'tool').length;
    let delta: Record<string, unknown>;
    let finishReason = 'stop';

    if (promptText.includes('先搜再发')) {
      if (toolResults === 0) {
        finishReason = 'tool_calls';
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-search-1',
            type: 'function',
            function: { name: 'feishu__search_documents', arguments: JSON.stringify({ query: '规划' }) },
          }],
        };
      } else if (toolResults === 1) {
        finishReason = 'tool_calls';
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-send-1',
            type: 'function',
            function: {
              name: 'feishu__send_message',
              arguments: JSON.stringify({ receiveId: 'oc_group_1', receiveIdType: 'chat_id', text: '同步最新规划' }),
            },
          }],
        };
      } else {
        delta = { role: 'assistant', content: '已搜索并发送飞书消息。' };
      }
    } else if (promptText.includes('测试拒绝') || promptText.includes('测试禁止') || promptText.includes('定时检查')) {
      if (toolResults === 0) {
        finishReason = 'tool_calls';
        delta = {
          role: 'assistant',
          tool_calls: [{
            index: 0,
            id: 'call-send-blocked',
            type: 'function',
            function: {
              name: 'feishu__send_message',
              arguments: JSON.stringify({ receiveId: 'oc_group_1', receiveIdType: 'chat_id', text: '不应发送' }),
            },
          }],
        };
      } else {
        delta = { role: 'assistant', content: '操作未执行。' };
      }
    } else {
      delta = { role: 'assistant', content: '完成。' };
    }

    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({
      id: 'chat-feishu',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) + '\n\ndata: [DONE]\n\n');
  });

  modelServer.listen(0, '127.0.0.1');
  await once(modelServer, 'listening');
  const address = modelServer.address();
  assert.ok(address && typeof address === 'object');

  const dataDir = join(directory, 'data');
  const server = await createServer(readConfig({
    HALO_DATA_DIR: dataDir,
    HALO_WORKSPACE_DIR: join(directory, 'workspace'),
    FEISHU_APP_ID: feishuConfig.appId,
    FEISHU_APP_SECRET: feishuConfig.appSecret,
  }));
  await configureModel(server, {
    model: 'fixture',
    api: 'chat-completions',
    apiKey: 'model-key',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
  });

  async function waitFor(runId: string, predicate: (view: RunView) => boolean): Promise<RunView> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${runId}` })).json());
      assert.notEqual(view.run.status, 'failed', `Run failed unexpectedly: ${view.run.error}`);
      if (predicate(view)) return view;
      await setTimeout(50);
    }
    throw new Error('Timed out waiting for run state');
  }

  try {
    // 1. Connect Feishu via OAuth route.
    const start = await server.inject({ method: 'POST', url: '/api/connectors/feishu/authorize', headers });
    const startBody = connectorAuthorizeResponse.parse(start.json());
    const state = new URL(startBody.url).searchParams.get('state');
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const cb = await server.inject({
      url: `${feishuCallbackPath}?code=agent-code&state=${state}`,
      cookies: { [cookie.name]: cookie.value },
    });
    assert.equal(cb.headers.location, '/settings?section=connectors&feishu=connected');

    // 2. Set feishu permission policy to 'allow': reads bypass approval, writes MUST STILL require approval!
    assert.equal((await server.inject({
      method: 'PUT',
      url: '/api/permissions',
      headers,
      payload: { feishu: 'allow' },
    })).statusCode, 200);

    const createdThread = thread.parse((await server.inject({
      method: 'POST', url: '/api/threads', headers, payload: { title: '飞书测试' },
    })).json());
    const createdRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${createdThread.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: '先搜再发' },
    })).json());

    // Wait until search finishes automatically and send_message parks for approval.
    const parked = await waitFor(createdRun.id, (view) =>
      view.run.status === 'waiting_approval' && view.accessRequests.some((req) => req.tool === 'feishu__send_message' && req.status === 'pending'));
    assert.equal(sendCalls, 0);
    assert.ok(parked.items.some((entry) => entry.kind === 'tool' && entry.name === 'feishu__search_documents' && entry.state === 'done'));
    // Only the write tool should have generated an access request (read bypassed under 'allow').
    assert.equal(parked.accessRequests.length, 1);
    const approval = parked.accessRequests[0];
    assert.ok(approval);
    assert.equal(approval.group, 'feishu');
    assert.equal(approval.tool, 'feishu__send_message');

    // Approve once -> executes once and transitions to applied.
    assert.equal((await server.inject({
      method: 'POST',
      url: `/api/access-requests/${approval.id}/decision`,
      headers,
      payload: { decision: 'approved' },
    })).statusCode, 200);

    const done = await waitFor(createdRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(sendCalls, 1);
    assert.equal(done.accessRequests[0]?.status, 'applied');
    assert.ok(done.operations.some((op) => op.tool === 'feishu__send_message' && op.replay === 'unsafe' && op.status === 'completed'));
    assert.doesNotMatch(modelInputs.join('\n'), secrets);

    // 3. Rejecting a write approval never calls Feishu send API.
    const rejectThread = thread.parse((await server.inject({
      method: 'POST', url: '/api/threads', headers, payload: { title: '飞书拒绝测试' },
    })).json());
    const rejectRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${rejectThread.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: '测试拒绝' },
    })).json());
    const parkedReject = await waitFor(rejectRun.id, (view) =>
      view.accessRequests.some((req) => req.tool === 'feishu__send_message' && req.status === 'pending'));
    await server.inject({
      method: 'POST',
      url: `/api/access-requests/${parkedReject.accessRequests[0]!.id}/decision`,
      headers,
      payload: { decision: 'rejected' },
    });
    const afterReject = await waitFor(rejectRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(sendCalls, 1);
    assert.equal(afterReject.accessRequests[0]?.status, 'rejected');

    // 4. Setting feishu policy to 'deny' blocks write without creating an approval request.
    assert.equal((await server.inject({
      method: 'PUT',
      url: '/api/permissions',
      headers,
      payload: { feishu: 'deny' },
    })).statusCode, 200);
    const denyThread = thread.parse((await server.inject({
      method: 'POST', url: '/api/threads', headers, payload: { title: '飞书禁止测试' },
    })).json());
    const denyRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${denyThread.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt: '测试禁止' },
    })).json());
    const afterDeny = await waitFor(denyRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(sendCalls, 1);
    assert.equal(afterDeny.accessRequests.length, 0);

    // 5. A trial run cannot send messages even with read permission.
    assert.equal((await server.inject({
      method: 'PUT',
      url: '/api/permissions',
      headers,
      payload: { feishu: 'allow' },
    })).statusCode, 200);
    const createdSchedule = schedule.parse((await server.inject({
      method: 'POST',
      url: '/api/schedules',
      headers,
      payload: {
        title: '飞书巡检',
        prompt: '定时检查飞书文档',
        time: '09:00',
        period: { kind: 'daily' },
        timezone: 'Asia/Shanghai',
        enabled: false,
      },
    })).json());
    const trialRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/schedules/${createdSchedule.id}/runs`,
      headers,
      payload: { key: randomUUID() },
    })).json());
    const trialDone = await waitFor(trialRun.id, (view) => view.run.status === 'succeeded');
    const trialTools = [...offeredByPrompt.entries()].find(([prompt]) => prompt.includes('定时检查'))?.[1] ?? [];
    assert.ok(trialTools.includes('feishu__search_documents'));
    assert.equal(trialDone.accessRequests.length, 0);
    assert.equal(sendCalls, 1);
    const blocked = trialDone.items.find((item) => item.kind === 'tool' && item.name === 'feishu__send_message');
    assert.equal(blocked?.kind, 'tool');
    assert.equal(blocked.state, 'error');
    assert.match(blocked.text, /只有用户发起的主对话可以执行外部写入操作/);
  } finally {
    await server.close();
    modelServer.close();
  }

  // 6. Verify one-shot claimAccess cannot be replayed after approval is applied.
  const store = new Store(join(dataDir, 'app.sqlite'));
  try {
    const requests = store.listAccessRequests();
    const applied = requests.find((item) => item.tool === 'feishu__send_message' && item.status === 'applied');
    assert.ok(applied);
    // Find taskId via a fresh claim test on an approved request, then confirm second claim fails.
    const freshRun = store.createRun({ prompt: 'one-shot check', requestKey: randomUUID(), trigger: 'manual' });
    store.dispatchAttempt(store.createAttempt(freshRun.id, 0), 999);
    const req = store.createAccessRequest({
      runId: freshRun.id,
      taskId: 999001,
      group: 'feishu',
      tool: 'feishu__send_message',
      scope: '{}',
      digest: 'digest-write-1',
      expiresAt: Date.now() + 60_000,
    });
    store.decideAccessRequest(req.id, 'approved');
    assert.equal(store.claimAccess(999001, 'feishu', 'wrong-digest'), false);
    assert.equal(store.claimAccess(999001, 'feishu', 'digest-write-1'), true);
    assert.equal(store.claimAccess(999001, 'feishu', 'digest-write-1'), false);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
