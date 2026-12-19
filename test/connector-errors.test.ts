import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { GoogleOAuth } from '../apps/server/connectors/auth/google-oauth.ts';
import { McpConnectorHost } from '../apps/server/connectors/mcp-host.ts';
import { runMcpHandler } from '../apps/server/connectors/servers/helpers.ts';

test('MCP validation and non-JSON Google token failures retain their status', async (t) => {
  const result = await runMcpHandler(async () => z.string().parse(1));
  assert.equal(result._meta?.haloStatusCode, 400);
  const auth = new GoogleOAuth({ clientId: 'fixture', clientSecret: 'fixture', callbackUrl: 'https://example.org/api/connectors/google/oauth/callback' });
  let status = 401;
  t.mock.method(globalThis, 'fetch', async () => new Response('upstream', { status }));
  await assert.rejects(auth.exchange({}), { statusCode: 401 });
  status = 429;
  await assert.rejects(auth.exchange({}), { statusCode: 429 });
});

test('MCP closes a server on handshake failure and allows reconnect', async (t) => {
  const host = new McpConnectorHost((_service, action) => action('fixture'));
  t.after(() => host.close());
  const close = t.mock.method(McpServer.prototype, 'close');
  t.mock.method(Client.prototype, 'connect', async () => { throw new Error('handshake'); }, { times: 1 });
  await assert.rejects(host.listTools('docs'), /handshake/);
  assert.equal(close.mock.callCount(), 1);
  assert.ok((await host.listTools('docs')).length);
});

test('Docs identifies the created document when inserting its initial body fails', async (t) => {
  const host = new McpConnectorHost((_service, action) => action('fixture'));
  t.after(() => host.close());
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => url.endsWith(':batchUpdate')
    ? new Response('', { status: 429 }) : Response.json({ documentId: 'saved123' }));
  await assert.rejects(host.callTool('docs', 'create_document', { title: 'doc', body: 'body' }),
    { statusCode: 429, message: /documentId: saved123/ });
  assert.equal(fetch.mock.callCount(), 2);
});
