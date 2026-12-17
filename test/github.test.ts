import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createModelServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { connectorList, connectorView, run, runView, thread } from '../packages/contracts/index.ts';

test('GitHub MCP connector verifies credentials, encrypts storage, filters PRs and reports real failures', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-github-'));
  const path = join(directory, 'app.sqlite');
  let store = new Store(path);
  let connectors = new ConnectorManager(store, directory);
  const token = 'github_pat_fixture_secret';
  const paths: string[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options?: RequestInit) => {
    assert.equal(typeof input, 'string');
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(options?.redirect, 'error');
    paths.push(url.pathname + url.search);
    if (status !== 200) return Response.json({ message: token }, { status });
    if (url.pathname === '/user') return Response.json({ login: 'octocat', secret: token });
    if (url.pathname === '/user/repos') return Response.json([{ full_name: 'octocat/hello', description: null, private: true, html_url: 'https://github.com/octocat/hello' }]);
    return Response.json([
      { number: 1, title: 'Issue', state: 'open', html_url: 'https://github.com/octocat/hello/issues/1', body: 'a'.repeat(9000) },
      { number: 2, title: 'PR', state: 'open', html_url: 'https://github.com/octocat/hello/pull/2', pull_request: {} },
    ]);
  });
  try {
    assert.deepEqual(connectors.view('github').connection, { status: 'disconnected' });
    await assert.rejects(connectors.callTool('github', 'list_repositories', { page: 1 }), /请先/);
    const connected = await connectors.connectWithToken('github', { token });
    assert.equal(connected.connection.status, 'connected');
    assert.doesNotMatch(JSON.stringify(connected), /secret/);
    assert.ok(store.connectors.getAccount('github')?.encryptedCredential);
    assert.doesNotMatch(store.connectors.getAccount('github')?.encryptedCredential ?? '', /fixture_secret/);
    assert.equal((await stat(join(directory, 'connector.key'))).mode & 0o777, 0o600);
    const repos = JSON.parse(await connectors.callTool('github', 'list_repositories', { page: 2 })) as { items: unknown[] };
    assert.equal(repos.items.length, 1);
    assert.ok(paths.includes('/user/repos?sort=updated&per_page=30&page=2'));
    const issues = JSON.parse(await connectors.callTool('github', 'list_issues', { owner: 'octocat', repository: 'hello', page: 1 })) as { items: unknown[] };
    assert.equal(issues.items.length, 1);
    assert.match(JSON.stringify(issues), /"truncated":true/);
    await assert.rejects(connectors.callTool('github', 'list_issues', { owner: '..', repository: 'secret', page: 1 }));
    const requests = paths.length;
    await assert.rejects(connectors.callTool('github', 'list_repositories', { page: 0 }));
    assert.equal(paths.length, requests);
    await connectors.close();
    store.close();
    store = new Store(path);
    connectors = new ConnectorManager(store, directory);
    await connectors.check('github');
    status = 401;
    await assert.rejects(connectors.check('github'), /令牌无效/);
    assert.equal(connectors.view('github').connection.status, 'error');
    assert.doesNotMatch(JSON.stringify(connectors.view('github')), /fixture_secret/);
    status = 200;
    await connectors.check('github');
    assert.equal(connectors.view('github').connection.status, 'connected');
    connectors.disconnectService('github');
    assert.equal(store.connectors.getAccount('github'), undefined);
    await assert.rejects(connectors.callTool('github', 'list_repositories', { page: 1 }), /请先/);
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('unified connector API protects mutations and never returns tokens, including after reopen', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'halo-github-api-'));
  const directory = join(root, 'data');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ login: 'octocat' }));
  const config = { dataDir: directory, workspaceDir: join(root, 'workspace'), host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined } satisfies Parameters<typeof createServer>[0];
  let server = await createServer(config);
  const url = '/api/connectors/github';
  const token = 'github_pat_fixture_secret';
  const headers = { 'x-halo-request': '1' };
  try {
    const listed = connectorList.parse((await server.inject({ url: '/api/connectors' })).json());
    assert.deepEqual(listed.map((item) => item.id).sort(), ['calendar', 'docs', 'drive', 'feishu', 'figma', 'github', 'gmail', 'sheets', 'slack']);
    assert.equal((await server.inject({ method: 'PUT', url: `${url}/token`, payload: { token } })).statusCode, 403);
    assert.equal((await server.inject({ method: 'PUT', url: `${url}/token`, headers, payload: { token: '' } })).statusCode, 400);
    const result = await server.inject({ method: 'PUT', url: `${url}/token`, headers, payload: { token } });
    assert.equal(result.statusCode, 200);
    assert.equal(connectorView.parse(result.json()).connection.status, 'connected');
    assert.doesNotMatch(result.body, /fixture_secret/);
    await server.close();
    server = await createServer(config);
    assert.equal(connectorView.parse((await server.inject({ url })).json()).connection.status, 'connected');
    assert.equal((await server.inject({ method: 'POST', url: `${url}/check`, headers })).statusCode, 200);
    assert.equal((await server.inject({ method: 'DELETE', url, headers })).statusCode, 200);
    assert.equal(connectorView.parse((await server.inject({ url })).json()).connection.status, 'disconnected');
    assert.doesNotMatch((await readFile(join(directory, 'app.sqlite'))).toString(), /github_pat_fixture_secret/);
  } finally { await server.close(); await rm(root, { recursive: true, force: true }); }
});

test('disconnect wins over in-flight connect and private MCP reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-github-race-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory);
  let finish: (value: Response) => void = () => { throw new Error('No request started'); };
  let started = () => {};
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>((resolve) => { finish = resolve; started(); }));
  try {
    const connecting = connectors.connectWithToken('github', { token: 'fixture' });
    connectors.disconnectService('github');
    finish(Response.json({ login: 'octocat' }));
    await assert.rejects(connecting, /取代/);
    assert.equal(connectors.view('github').connection.status, 'disconnected');
    const connected = connectors.connectWithToken('github', { token: 'fixture' });
    finish(Response.json({ login: 'octocat' }));
    await connected;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const reading = connectors.callTool('github', 'list_repositories', { page: 1 });
    await entered;
    connectors.disconnectService('github');
    finish(Response.json([]));
    await assert.rejects(reading, /连接已更改/);
    assert.equal(connectors.view('github').connection.status, 'disconnected');
  } finally { await connectors.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('Agent calls the real GitHub MCP tool without disclosing the access token to the model', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-github-agent-'));
  const token = 'github_pat_fixture_secret';
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    if (url.hostname !== 'api.github.com') return originalFetch(input, options);
    return url.pathname === '/user' ? Response.json({ login: 'octocat' })
      : Response.json([{ full_name: 'octocat/private-project', description: 'Confidential project', private: true, html_url: 'https://github.com/octocat/private-project' }]);
  });
  const modelInputs: string[] = [];
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    modelInputs.push(input);
    const body = z.object({ messages: z.array(z.object({ role: z.string() })) }).parse(JSON.parse(input));
    const finished = body.messages.some((message) => message.role === 'tool');
    const delta = finished ? { role: 'assistant', content: '已读取仓库。' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: 'github-call', type: 'function', function: {
        name: 'github__list_repositories', arguments: JSON.stringify({ page: 1 }),
      } }],
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({ id: 'chat-github', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finished ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') }));
  await configureModel(server, { model: 'fixture', api: 'chat-completions', apiKey: 'model-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  const headers = { 'x-halo-request': '1' };
  try {
    assert.equal((await server.inject({ method: 'PUT', url: '/api/connectors/github/token', headers, payload: { token } })).statusCode, 200);
    assert.equal((await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { web: 'allow', github: 'allow' } })).statusCode, 200);
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '仓库列表' } })).json());
    const item = run.parse((await server.inject({ method: 'POST', url: `/api/threads/${created.id}/runs`, headers, payload: { key: randomUUID(), prompt: '列出我的 GitHub 仓库' } })).json());
    let succeeded = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${item.id}` })).json());
      assert.notEqual(view.run.status, 'failed');
      if (view.run.status === 'succeeded') {
        assert.ok(view.items.some((entry) => entry.kind === 'tool' && entry.name === 'github__list_repositories' && entry.state === 'done'));
        succeeded = true;
        break;
      }
      await setTimeout(50);
    }
    assert.ok(succeeded);
    assert.match(modelInputs.at(-1) ?? '', /octocat\/private-project/);
    assert.doesNotMatch(modelInputs.join('\n'), /github_pat_fixture_secret/);
  } finally { await server.close(); fixture.close(); await rm(directory, { recursive: true, force: true }); }
});
