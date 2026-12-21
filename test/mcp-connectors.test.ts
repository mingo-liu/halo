import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { hasSideEffect, replayPolicy } from '../apps/server/agent/execution-policy.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { Store } from '../apps/server/storage/store.ts';

test('in-process MCP servers expose fine-grained read-only tools and catalog enforces fail-closed replay policy', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-mcp-host-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory);
  t.after(async () => {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const githubTools = await connectors.listMcpTools('github');
  assert.deepEqual(githubTools.map((tool) => tool.name).sort(), ['list_issues', 'list_repositories']);
  const gmailTools = await connectors.listMcpTools('gmail');
  assert.deepEqual(gmailTools.map((tool) => tool.name).sort(), ['get_message', 'get_thread', 'search_messages']);
  const calendarTools = await connectors.listMcpTools('calendar');
  assert.deepEqual(calendarTools.map((tool) => tool.name).sort(), ['list_calendars', 'list_events']);
  const driveTools = await connectors.listMcpTools('drive');
  assert.deepEqual(driveTools.map((tool) => tool.name).sort(), ['create_folder', 'create_text_file', 'get_file', 'list_files', 'update_file_metadata']);
  const docsTools = await connectors.listMcpTools('docs');
  assert.deepEqual(docsTools.map((tool) => tool.name).sort(), ['append_text', 'create_document', 'get_document', 'replace_text']);
  const sheetsTools = await connectors.listMcpTools('sheets');
  assert.deepEqual(sheetsTools.map((tool) => tool.name).sort(), ['append_rows', 'create_spreadsheet', 'get_spreadsheet', 'read_range', 'update_range']);
  const figmaTools = await connectors.listMcpTools('figma');
  assert.deepEqual(
    figmaTools.map((tool) => tool.name).sort(),
    ['export_node_image', 'get_file_summary', 'get_node', 'list_comments', 'post_comment'],
  );
  const slackTools = await connectors.listMcpTools('slack');
  assert.deepEqual(slackTools.map((tool) => tool.name).sort(), [
    'get_channel_history',
    'get_thread_replies',
    'list_channels',
    'search_messages',
    'send_message',
  ]);
  const feishuTools = await connectors.listMcpTools('feishu');
  assert.deepEqual(feishuTools.map((tool) => tool.name).sort(), [
    'get_document',
    'list_chats',
    'list_messages',
    'list_wiki_nodes',
    'list_wiki_spaces',
    'search_documents',
    'send_message',
  ]);

  for (const name of [
    'github__list_repositories',
    'github__list_issues',
    'gmail__search_messages',
    'gmail__get_message',
    'gmail__get_thread',
    'calendar__list_calendars',
    'calendar__list_events',
    'drive__list_files',
    'drive__get_file',
    'docs__get_document',
    'sheets__get_spreadsheet',
    'sheets__read_range',
    'figma__get_file_summary',
    'figma__get_node',
    'figma__list_comments',
    'figma__export_node_image',
    'slack__list_channels',
    'slack__get_channel_history',
    'slack__get_thread_replies',
    'slack__search_messages',
    'feishu__search_documents',
    'feishu__get_document',
    'feishu__list_wiki_spaces',
    'feishu__list_wiki_nodes',
    'feishu__list_chats',
    'feishu__list_messages',
  ]) {
    assert.equal(replayPolicy(name), 'safe');
    assert.equal(hasSideEffect(name), false);
    assert.ok(connectors.toolBinding(name));
  }
  for (const name of [
    'drive__create_folder',
    'drive__create_text_file',
    'drive__update_file_metadata',
    'docs__create_document',
    'docs__append_text',
    'docs__replace_text',
    'sheets__create_spreadsheet',
    'sheets__update_range',
    'sheets__append_rows',
    'figma__post_comment',
    'slack__send_message',
    'feishu__send_message',
  ]) {
    assert.equal(replayPolicy(name), 'unsafe');
    assert.equal(hasSideEffect(name), true);
    const binding = connectors.toolBinding(name);
    assert.ok(binding);
    assert.equal(binding.mode, 'write');
    assert.equal(binding.childAllowed, false);
  }
  assert.equal(replayPolicy('github_read'), 'unsafe');
  assert.equal(replayPolicy('unlisted__write_tool'), 'unsafe');

  const views = connectors.listViews();
  assert.deepEqual(views.map((item) => ({ id: item.id, category: item.category, featured: item.featured })), [
    { id: 'gmail', category: 'productivity', featured: true },
    { id: 'calendar', category: 'productivity', featured: true },
    { id: 'drive', category: 'productivity', featured: true },
    { id: 'docs', category: 'productivity', featured: true },
    { id: 'sheets', category: 'productivity', featured: true },
    { id: 'github', category: 'developer', featured: true },
    { id: 'slack', category: 'communication', featured: true },
    { id: 'feishu', category: 'communication', featured: true },
    { id: 'figma', category: 'design', featured: true },
  ]);
});

test('v5 upgrade drops legacy connector tables and safely cancels pending legacy connector approvals', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-mcp-v5-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'app.sqlite');

  // Seed a v4-like database with legacy connector tables and a pending legacy approval.
  const store = new Store(path);
  const created = store.createRun({ prompt: '旧版连接器读取', requestKey: randomUUID(), trigger: 'manual' });
  store.close();

  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE github_connection (id INTEGER PRIMARY KEY, login TEXT NOT NULL, encryptedToken TEXT NOT NULL, checkedAt INTEGER NOT NULL, message TEXT NOT NULL) STRICT;
      INSERT INTO github_connection VALUES (1, 'legacy-user', 'ciphertext', 1, '');
      CREATE TABLE github_app (id INTEGER PRIMARY KEY, encryptedCredentials TEXT NOT NULL) STRICT;
      INSERT INTO github_app VALUES (1, 'app-ciphertext');
      CREATE TABLE google_connection (id INTEGER PRIMARY KEY, subject TEXT NOT NULL, email TEXT NOT NULL, encryptedCredential TEXT NOT NULL, services TEXT NOT NULL) STRICT;
      INSERT INTO google_connection VALUES (1, 'sub', 'old@example.com', 'google-ciphertext', '{}');
      CREATE TABLE permissions (id INTEGER PRIMARY KEY, web TEXT NOT NULL, github TEXT NOT NULL, notes TEXT NOT NULL) STRICT;
      INSERT INTO permissions VALUES (1, 'ask', 'allow', 'ask');
      DROP TABLE connector_services;
      DROP TABLE connector_accounts;
      DROP TABLE connector_apps;
      DROP TABLE permission_policies;
      PRAGMA user_version = 4;
    `);
    db.prepare("UPDATE runs SET status = 'waiting_approval' WHERE id = ?").run(created.id);
    db.prepare(`INSERT INTO access_requests (id, runId, taskId, "group", tool, scope, digest, expiresAt, status, signalPending)
      VALUES (?, ?, 1, 'github', 'github_read', '{}', 'legacy', ?, 'pending', 1)`)
      .run(randomUUID(), created.id, Date.now() + 60_000);
  } finally { db.close(); }

  const upgraded = new Store(path);
  try {
    assert.equal(upgraded.getRun(created.id)?.cancelRequested, true);
    assert.equal(upgraded.accessRequestsForRun(created.id)[0]?.status, 'cancelled');
    assert.equal(upgraded.getPermissions().web, 'ask');
    assert.equal(upgraded.getPermissions().github, 'ask');
    assert.equal(upgraded.connectors.getAccount('github'), undefined);
    assert.equal(upgraded.connectors.getAccount('google'), undefined);
    assert.equal(upgraded.connectors.getApp('github'), undefined);
  } finally { upgraded.close(); }

  const check = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const legacy of ['github_connection', 'github_app', 'google_connection', 'permissions']) {
      assert.ok(!tables.includes(legacy), `Expected legacy table ${legacy} to be dropped`);
    }
    for (const unified of ['connector_accounts', 'connector_services', 'connector_apps', 'permission_policies']) {
      assert.ok(tables.includes(unified), `Expected unified table ${unified} to exist`);
    }
  } finally { check.close(); }
});

test('missing or rotated connector.key does not crash startup and allows Google disconnect and reconnect', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-key-recovery-'));
  const store = new Store(join(directory, 'app.sqlite'));
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  // Seed encrypted GitHub App and Google account with an initial connector.key, then delete connector.key.
  const initialCreds = new ConnectorCredentials(directory);
  store.connectors.saveApp('github', initialCreds.encrypt(JSON.stringify({
    clientId: 'Iv1.test',
    clientSecret: 'secret',
    callbackUrl: 'http://127.0.0.1:8788/api/connectors/github/callback',
  })));
  const now = Date.now();
  store.connectors.saveAccountAndServices(
    {
      providerId: 'google',
      accountKey: 'default',
      subject: 'sub-123',
      label: 'alice@example.com',
      encryptedCredential: initialCreds.encrypt(JSON.stringify({
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: now + 3_600_000,
        scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
        clientId: 'google-client',
        sendCapable: true,
        refreshExpiresAt: null,
      })),
      metadata: { sendCapable: true },
      updatedAt: now,
    },
    [{
      serviceId: 'gmail',
      providerId: 'google',
      accountKey: 'default',
      revision: randomUUID(),
      checkedAt: now,
      message: '',
      state: {},
    }],
  );
  await unlink(join(directory, 'connector.key'));

  // 1. Startup must not crash even though saved GitHub App cannot be decrypted.
  const manager = new ConnectorManager(store, directory, {
    google: {
      clientId: 'google-client',
      clientSecret: 'google-secret',
      callbackUrl: 'http://127.0.0.1:8788/api/connectors/google/callback',
    },
  });
  t.after(() => manager.close());
  assert.equal(manager.githubOAuth, undefined);

  // 2. Same-account Google reconnect with unreadable previous credential preserves metadata.sendCapable protection.
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
        token_type: 'Bearer',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('openidconnect.googleapis.com/v1/userinfo')) {
      return new Response(JSON.stringify({
        sub: 'sub-123',
        email: 'alice@example.com',
        email_verified: true,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
  try {
    // 2. Same-account Google reconnect with unreadable previous credential succeeds and preserves metadata.sendCapable protection.
    const auth = manager.beginAuthorize('gmail', 'http://127.0.0.1:8788', { service: 'gmail', granular: false });
    assert.equal(auth.kind, 'popup');
    const cookie = auth.cookie.split(';')[0]!;
    await manager.completeGoogleAuthorization({ code: 'auth-code', state: auth.state }, cookie);
    const refreshed = store.connectors.getAccount('google');
    assert.ok(refreshed);
    assert.equal(refreshed.metadata.sendCapable, true);
    const freshCreds = new ConnectorCredentials(directory);
    const decrypted = JSON.parse(freshCreds.decrypt(refreshed.encryptedCredential));
    assert.equal(decrypted.refreshToken, 'new-refresh');
    assert.equal(decrypted.sendCapable, true);

    // 3. Corrupting connector.key again and restarting: disconnectProvider('google') still deletes the local account cleanly.
    await writeFile(join(directory, 'connector.key'), Buffer.alloc(32, 7));
    const restarted = new ConnectorManager(store, directory, {
      google: {
        clientId: 'google-client',
        clientSecret: 'google-secret',
        callbackUrl: 'http://127.0.0.1:8788/api/connectors/google/callback',
      },
    });
    t.after(() => restarted.close());
    await assert.rejects(restarted.disconnectProvider('google'), { statusCode: 410, message: /Google 账号设置/ });
    assert.equal(restarted.view('gmail').connection.status, 'disconnected');
    assert.equal(store.connectors.getAccount('google'), undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});
