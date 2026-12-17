import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { z } from 'zod';
import { readConfig } from '../apps/server/config.ts';
import { googleCallbackPath, googleCredential, googleScopes } from '../apps/server/connectors/auth/google-oauth.ts';
import { ConnectorCredentials } from '../apps/server/connectors/connector-credentials.ts';
import { ConnectorManager } from '../apps/server/connectors/manager.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import {
  connectorAuthorizeResponse,
  connectorView,
  run,
  runView,
  schedule,
  thread,
} from '../packages/contracts/index.ts';
import type { GoogleService, RunView } from '../packages/contracts/index.ts';
import { configureModel } from './fixtures/model-settings.ts';

const origin = 'http://127.0.0.1:8788';
const oauth = { clientId: 'ws-client', clientSecret: 'ws-secret', callbackUrl: `${origin}${googleCallbackPath}` };
const identity = { sub: 'ws-google-sub', email: 'workspace@example.com', email_verified: true };
const headers = { 'x-halo-request': '1', host: '127.0.0.1:8788' };

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'halo-gws-'));
  const store = new Store(join(directory, 'app.sqlite'));
  const connectors = new ConnectorManager(store, directory, { google: oauth, origin, mailEnabled: true });
  t.after(async () => {
    await connectors.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, store, connectors };
}

type MockRequest = { url: URL; options?: RequestInit };

function mockGoogle(
  t: TestContext,
  options: {
    scopes?: () => string[];
    respond?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
  } = {},
) {
  const original = globalThis.fetch;
  const requests: MockRequest[] = [];
  const defaultScopes = () => [
    'openid',
    'email',
    ...googleScopes.gmail,
    ...googleScopes.calendar,
    ...googleScopes.drive,
    ...googleScopes.docs,
    ...googleScopes.sheets,
  ];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? new URL(input.url) : new URL(input);
    const hosts = [
      'oauth2.googleapis.com',
      'openidconnect.googleapis.com',
      'gmail.googleapis.com',
      'www.googleapis.com',
      'docs.googleapis.com',
      'sheets.googleapis.com',
    ];
    if (!hosts.includes(url.hostname)) return original(input, init);
    requests.push({ url, options: init });
    assert.equal(init?.redirect, 'error');
    const custom = options.respond?.(url, init);
    if (custom !== undefined) return custom;
    if (url.pathname === '/token') {
      return Response.json({
        access_token: 'ws-access-token',
        refresh_token: 'ws-refresh-token',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: (options.scopes ?? defaultScopes)().join(' '),
      });
    }
    if (url.pathname === '/revoke') return new Response('');
    assert.match(new Headers(init?.headers).get('authorization') ?? '', /^Bearer ws-/);
    if (url.pathname === '/v1/userinfo') return Response.json(identity);
    if (url.pathname === '/drive/v3/files' && (!init?.method || init.method === 'GET')) {
      return Response.json({
        files: [
          { id: 'file_txt', name: 'notes.md', mimeType: 'text/markdown', size: '120', modifiedTime: '2026-12-10T10:00:00Z' },
        ],
        nextPageToken: 'drive-next-1',
      });
    }
    throw new Error(`Unexpected mocked Google request: ${init?.method ?? 'GET'} ${url.href}`);
  });
  return requests;
}

async function connectService(connectors: ConnectorManager, service: GoogleService) {
  const authorization = connectors.beginAuthorize(service, origin, { service, granular: false });
  assert.equal(authorization.kind, 'popup');
  const state = new URL(authorization.url).searchParams.get('state');
  await connectors.completeGoogleAuthorization({ state, code: 'fixture-code' }, authorization.cookie);
  return authorization;
}

test('incremental Google OAuth preserves sibling services, checks Drive/Docs/Sheets, and revokes all services on provider disconnect', async (t) => {
  const { directory, store, connectors } = await fixture(t);
  let grantedScopes: string[] = ['openid', 'email', ...googleScopes.gmail];
  const requests = mockGoogle(t, { scopes: () => grantedScopes });

  await connectService(connectors, 'gmail');
  assert.equal(connectors.view('gmail').connection.status, 'connected');
  assert.equal(connectors.view('drive').connection.status, 'disconnected');

  // Incrementally connect Drive
  grantedScopes = [...grantedScopes, ...googleScopes.drive];
  const driveAuth = await connectService(connectors, 'drive');
  const driveUrlScopes = new URL(driveAuth.url).searchParams.get('scope') ?? '';
  assert.ok(driveUrlScopes.includes(googleScopes.gmail[0]!));
  assert.ok(driveUrlScopes.includes(googleScopes.drive[0]!));
  assert.equal(connectors.view('gmail').connection.status, 'connected');
  assert.equal(connectors.view('drive').connection.status, 'connected');

  // Incrementally connect Docs and Sheets
  grantedScopes = [...grantedScopes, ...googleScopes.docs];
  await connectService(connectors, 'docs');
  grantedScopes = [...grantedScopes, ...googleScopes.sheets];
  const sheetsAuth = await connectService(connectors, 'sheets');
  const sheetsUrlScopes = new URL(sheetsAuth.url).searchParams.get('scope') ?? '';
  for (const requiredScope of [...googleScopes.gmail, ...googleScopes.drive, ...googleScopes.docs, ...googleScopes.sheets]) {
    assert.ok(sheetsUrlScopes.includes(requiredScope), `expected scope ${requiredScope}`);
  }

  // Replacing Gmail permissions preserves Drive, Docs, and Sheets
  const replaceGmailAuth = connectors.beginAuthorize('gmail', origin, { gmailPermissions: ['gmail'] });
  const replaceScopes = new URL(replaceGmailAuth.url).searchParams.get('scope') ?? '';
  for (const preserved of [...googleScopes.drive, ...googleScopes.docs, ...googleScopes.sheets]) {
    assert.ok(replaceScopes.includes(preserved), `replaceGmail should preserve ${preserved}`);
  }
  await connectors.completeGoogleAuthorization(
    { state: new URL(replaceGmailAuth.url).searchParams.get('state'), code: 'code' },
    replaceGmailAuth.cookie,
  );
  assert.equal(connectors.view('drive').connection.status, 'connected');
  assert.equal(connectors.view('docs').connection.status, 'connected');
  assert.equal(connectors.view('sheets').connection.status, 'connected');

  // Lightweight authenticated checks
  const beforeChecks = requests.length;
  assert.equal((await connectors.check('drive')).connection.status, 'connected');
  assert.equal((await connectors.check('docs')).connection.status, 'connected');
  assert.equal((await connectors.check('sheets')).connection.status, 'connected');
  const checkRequests = requests.slice(beforeChecks);
  assert.ok(checkRequests.some((r) => r.url.pathname === '/drive/v3/files' && r.url.searchParams.get('pageSize') === '1'));
  assert.equal(checkRequests.filter((r) => r.url.pathname === '/v1/userinfo').length, 2);

  // Missing scope in stored credential fails check('docs') with 403
  const saved = store.connectors.getAccount('google');
  assert.ok(saved);
  const cipher = new ConnectorCredentials(directory);
  const decoded = googleCredential.parse(JSON.parse(cipher.decrypt(saved.encryptedCredential)));
  store.connectors.saveAccount({
    ...saved,
    encryptedCredential: cipher.encrypt(JSON.stringify({
      ...decoded,
      scopes: decoded.scopes.filter((scope) => scope !== googleScopes.docs[0]),
    })),
  });
  await assert.rejects(connectors.check('docs'), /未授予/);
  assert.equal(connectors.view('docs').connection.status, 'error');

  // Disconnect Drive only preserves Gmail, Docs, Sheets
  connectors.disconnectService('drive');
  assert.equal(connectors.view('drive').connection.status, 'disconnected');
  assert.equal(connectors.view('gmail').connection.status, 'connected');
  assert.equal(connectors.view('docs').connection.status, 'error');
  assert.equal(connectors.view('sheets').connection.status, 'connected');

  // Disconnect provider clears all Google services
  await connectors.disconnectProvider('google');
  for (const id of ['gmail', 'calendar', 'drive', 'docs', 'sheets']) {
    assert.equal(connectors.view(id).connection.status, 'disconnected');
  }
  assert.equal(store.connectors.getAccount('google'), undefined);
});

test('Google Drive MCP tools handle search, text pagination, Workspace export, binary fallback, and write operations', async (t) => {
  const { connectors } = await fixture(t);
  const longText = 'Line1\n' + 'x'.repeat(8500);
  const requests = mockGoogle(t, {
    respond(url, init) {
      if (url.pathname === '/drive/v3/files' && init?.method === 'POST') {
        const body = z.object({ name: z.string(), mimeType: z.string(), parents: z.string().array().optional() }).parse(JSON.parse(String(init.body)));
        assert.equal(body.mimeType, 'application/vnd.google-apps.folder');
        return Response.json({ id: 'folder_new', name: body.name, mimeType: body.mimeType, parents: body.parents });
      }
      if (url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
        const contentType = new Headers(init.headers).get('content-type') ?? '';
        assert.match(contentType, /^multipart\/related; boundary=halo-drive-/);
        const body = String(init.body);
        assert.match(body, /"name":"report\.md"/);
        assert.match(body, /# Q4 Summary/);
        return Response.json({ id: 'file_new', name: 'report.md', mimeType: 'text/markdown', size: '12' });
      }
      if (url.pathname === '/drive/v3/files/file_txt' && init?.method === 'PATCH') {
        const body = z.object({ name: z.string().optional(), description: z.string().optional() }).parse(JSON.parse(String(init.body)));
        return Response.json({ id: 'file_txt', name: body.name ?? 'notes.md', mimeType: 'text/markdown', description: body.description });
      }
      if (url.pathname === '/drive/v3/files/file_txt' && url.searchParams.get('alt') === 'media') {
        return new Response(longText, { headers: { 'content-type': 'text/markdown' } });
      }
      if (url.pathname === '/drive/v3/files/file_txt') {
        return Response.json({ id: 'file_txt', name: 'notes.md', mimeType: 'text/markdown', size: String(longText.length) });
      }
      if (url.pathname === '/drive/v3/files/gdoc_1/export') {
        assert.equal(url.searchParams.get('mimeType'), 'text/plain');
        return new Response('Exported Google Doc text');
      }
      if (url.pathname === '/drive/v3/files/gdoc_1') {
        return Response.json({ id: 'gdoc_1', name: 'Design Doc', mimeType: 'application/vnd.google-apps.document' });
      }
      if (url.pathname === '/drive/v3/files/bin_1') {
        return Response.json({ id: 'bin_1', name: 'archive.zip', mimeType: 'application/zip', size: '99999' });
      }
      return undefined;
    },
  });

  await connectService(connectors, 'drive');

  const listed = JSON.parse(await connectors.callTool('drive', 'list_files', {
    query: "Bob's Plan",
    folderId: 'parent_1',
    mimeType: 'text/markdown',
    pageSize: 10,
  })) as { items: { id: string }[]; nextPageToken: string | null };
  assert.equal(listed.items[0]?.id, 'file_txt');
  assert.equal(listed.nextPageToken, 'drive-next-1');
  const listReq = requests.find((r) => r.url.pathname === '/drive/v3/files' && r.url.searchParams.has('q'));
  assert.ok(listReq?.url.searchParams.get('q')?.includes("Bob\\'s Plan"));
  assert.ok(listReq?.url.searchParams.get('q')?.includes("'parent_1' in parents"));

  const page1 = JSON.parse(await connectors.callTool('drive', 'get_file', { fileId: 'file_txt', offset: 0 })) as {
    text: string; nextOffset: number | null; contentUnavailable: boolean;
  };
  assert.equal(page1.contentUnavailable, false);
  assert.equal(page1.text.length, 8000);
  assert.equal(page1.nextOffset, 8000);

  const page2 = JSON.parse(await connectors.callTool('drive', 'get_file', { fileId: 'file_txt', offset: 8000 })) as {
    text: string; nextOffset: number | null;
  };
  assert.equal(page2.text.length, longText.length - 8000);
  assert.equal(page2.nextOffset, null);

  const exported = JSON.parse(await connectors.callTool('drive', 'get_file', { fileId: 'gdoc_1' })) as {
    text: string; exportedMimeType: string;
  };
  assert.equal(exported.exportedMimeType, 'text/plain');
  assert.equal(exported.text, 'Exported Google Doc text');

  const binary = JSON.parse(await connectors.callTool('drive', 'get_file', { fileId: 'bin_1' })) as {
    contentUnavailable: boolean; name: string;
  };
  assert.equal(binary.contentUnavailable, true);
  assert.equal(binary.name, 'archive.zip');

  const folder = JSON.parse(await connectors.callTool('drive', 'create_folder', { name: 'Projects', parentId: 'root_1' })) as {
    file: { id: string; name: string };
  };
  assert.equal(folder.file.id, 'folder_new');

  const textFile = JSON.parse(await connectors.callTool('drive', 'create_text_file', {
    name: 'report.md',
    content: '# Q4 Summary',
    mimeType: 'text/markdown',
    parentId: 'folder_new',
  })) as { file: { id: string } };
  assert.equal(textFile.file.id, 'file_new');

  const updated = JSON.parse(await connectors.callTool('drive', 'update_file_metadata', {
    fileId: 'file_txt',
    name: 'renamed.md',
    description: 'Updated notes',
  })) as { file: { name: string; description: string } };
  assert.equal(updated.file.name, 'renamed.md');
  assert.equal(updated.file.description, 'Updated notes');

  // Reject empty update and invalid resource ID without calling Google
  const beforeInvalid = requests.length;
  await assert.rejects(connectors.callTool('drive', 'update_file_metadata', { fileId: 'file_txt' }));
  await assert.rejects(connectors.callTool('drive', 'get_file', { fileId: '../escape' }));
  assert.equal(requests.length, beforeInvalid);
});

test('Google Docs and Sheets MCP tools read, paginate, create, append, replace, and update ranges', async (t) => {
  const { connectors } = await fixture(t);
  const bigParagraph = 'DocStart\n' + 'b'.repeat(8200);
  mockGoogle(t, {
    respond(url, init) {
      // Docs API
      if (url.hostname === 'docs.googleapis.com') {
        if (url.pathname === '/v1/documents/doc_1' && (!init?.method || init.method === 'GET')) {
          return Response.json({
            documentId: 'doc_1',
            title: 'Project Spec',
            revisionId: 'rev-1',
            body: {
              content: [
                { paragraph: { elements: [{ textRun: { content: bigParagraph } }] } },
                { table: { tableRows: [{ tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: 'CellA\n' } }] } }] }, { content: [{ paragraph: { elements: [{ textRun: { content: 'CellB\n' } }] } }] }] }] } },
              ],
            },
          });
        }
        if (url.pathname === '/v1/documents' && init?.method === 'POST') {
          const body = z.object({ title: z.string() }).parse(JSON.parse(String(init.body)));
          return Response.json({ documentId: 'doc_new', title: body.title, revisionId: 'rev-init' });
        }
        if (url.pathname === '/v1/documents/doc_new:batchUpdate' && init?.method === 'POST') {
          const body = z.object({ requests: z.array(z.record(z.string(), z.unknown())) }).parse(JSON.parse(String(init.body)));
          assert.ok(body.requests[0]?.insertText);
          return Response.json({ documentId: 'doc_new', writeControl: { requiredRevisionId: 'rev-after-body' } });
        }
        if (url.pathname === '/v1/documents/doc_1:batchUpdate' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { requests: Record<string, unknown>[] };
          if (body.requests[0]?.insertText) {
            return Response.json({ documentId: 'doc_1', writeControl: { requiredRevisionId: 'rev-2' } });
          }
          if (body.requests[0]?.replaceAllText) {
            return Response.json({
              documentId: 'doc_1',
              replies: [{ replaceAllText: { occurrencesChanged: 3 } }],
              writeControl: { requiredRevisionId: 'rev-3' },
            });
          }
        }
      }
      // Sheets API
      if (url.hostname === 'sheets.googleapis.com') {
        if (url.pathname === '/v4/spreadsheets/sheet_1' && (!init?.method || init.method === 'GET')) {
          return Response.json({
            spreadsheetId: 'sheet_1',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_1/edit',
            properties: { title: 'Q4 Budget', locale: 'en_US', timeZone: 'UTC' },
            sheets: [{ properties: { sheetId: 0, title: 'Summary', index: 0, gridProperties: { rowCount: 100, columnCount: 26 } } }],
          });
        }
        if (url.pathname.startsWith('/v4/spreadsheets/sheet_1/values/') && (!init?.method || init.method === 'GET')) {
          return Response.json({
            range: 'Summary!A1:B2',
            majorDimension: 'ROWS',
            values: [['Item', 'Amount'], ['Cloud', 1200]],
          });
        }
        if (url.pathname === '/v4/spreadsheets' && init?.method === 'POST') {
          const body = z.object({
            properties: z.object({ title: z.string() }),
            sheets: z.array(z.object({ properties: z.object({ title: z.string() }) })).optional(),
          }).parse(JSON.parse(String(init.body)));
          return Response.json({
            spreadsheetId: 'sheet_new',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_new/edit',
            properties: { title: body.properties.title },
            sheets: (body.sheets ?? [{ properties: { title: 'Sheet1' } }]).map((s, index) => ({
              properties: { sheetId: index, title: s.properties.title, index },
            })),
          });
        }
        if (url.pathname.endsWith(':append') && init?.method === 'POST') {
          assert.equal(url.searchParams.get('valueInputOption'), 'RAW');
          assert.equal(url.searchParams.get('insertDataOption'), 'INSERT_ROWS');
          return Response.json({
            spreadsheetId: 'sheet_1',
            tableRange: 'Summary!A1:B2',
            updates: { updatedRange: 'Summary!A3:B3', updatedRows: 1, updatedColumns: 2, updatedCells: 2 },
          });
        }
        if (url.pathname.startsWith('/v4/spreadsheets/sheet_1/values/') && init?.method === 'PUT') {
          assert.equal(url.searchParams.get('valueInputOption'), 'USER_ENTERED');
          return Response.json({
            spreadsheetId: 'sheet_1',
            updatedRange: 'Summary!A2:B2',
            updatedRows: 1,
            updatedColumns: 2,
            updatedCells: 2,
          });
        }
      }
      return undefined;
    },
  });

  await connectService(connectors, 'docs');
  await connectService(connectors, 'sheets');

  // Docs tools
  const docPage1 = JSON.parse(await connectors.callTool('docs', 'get_document', { documentId: 'doc_1', offset: 0 })) as {
    title: string; revisionId: string; text: string; nextOffset: number | null;
  };
  assert.equal(docPage1.title, 'Project Spec');
  assert.equal(docPage1.revisionId, 'rev-1');
  assert.equal(docPage1.nextOffset, 8000);

  const docPage2 = JSON.parse(await connectors.callTool('docs', 'get_document', { documentId: 'doc_1', offset: 8000 })) as {
    text: string; nextOffset: number | null;
  };
  assert.match(docPage2.text, /CellA\tCellB/);
  assert.equal(docPage2.nextOffset, null);

  const createdDoc = JSON.parse(await connectors.callTool('docs', 'create_document', {
    title: 'Meeting Notes',
    body: 'Agenda item 1',
  })) as { documentId: string; revisionId: string; bodyInserted: boolean };
  assert.equal(createdDoc.documentId, 'doc_new');
  assert.equal(createdDoc.revisionId, 'rev-after-body');
  assert.equal(createdDoc.bodyInserted, true);

  const appended = JSON.parse(await connectors.callTool('docs', 'append_text', {
    documentId: 'doc_1',
    text: '\nAction item',
  })) as { revisionId: string; appendedCharacters: number };
  assert.equal(appended.revisionId, 'rev-2');
  assert.equal(appended.appendedCharacters, 12);

  const replaced = JSON.parse(await connectors.callTool('docs', 'replace_text', {
    documentId: 'doc_1',
    containsText: 'TBD',
    replaceText: 'Done',
    matchCase: true,
  })) as { occurrencesChanged: number; revisionId: string };
  assert.equal(replaced.occurrencesChanged, 3);
  assert.equal(replaced.revisionId, 'rev-3');

  // Sheets tools
  const sheetMeta = JSON.parse(await connectors.callTool('sheets', 'get_spreadsheet', { spreadsheetId: 'sheet_1' })) as {
    title: string; sheets: { title: string; rowCount: number }[];
  };
  assert.equal(sheetMeta.title, 'Q4 Budget');
  assert.equal(sheetMeta.sheets[0]?.title, 'Summary');

  const values = JSON.parse(await connectors.callTool('sheets', 'read_range', { spreadsheetId: 'sheet_1', range: 'Summary!A1:B2' })) as {
    values: unknown[][]; truncated: boolean;
  };
  assert.deepEqual(values.values, [['Item', 'Amount'], ['Cloud', 1200]]);
  assert.equal(values.truncated, false);

  const createdSheet = JSON.parse(await connectors.callTool('sheets', 'create_spreadsheet', {
    title: 'OKRs',
    sheetTitles: ['Q1', 'Q2'],
  })) as { spreadsheetId: string; sheets: { title: string }[] };
  assert.equal(createdSheet.spreadsheetId, 'sheet_new');
  assert.deepEqual(createdSheet.sheets.map((s) => s.title), ['Q1', 'Q2']);

  const updatedRange = JSON.parse(await connectors.callTool('sheets', 'update_range', {
    spreadsheetId: 'sheet_1',
    range: 'Summary!A2:B2',
    values: [['Compute', 1500]],
    valueInputOption: 'USER_ENTERED',
  })) as { updatedCells: number };
  assert.equal(updatedRange.updatedCells, 2);

  const appendedRows = JSON.parse(await connectors.callTool('sheets', 'append_rows', {
    spreadsheetId: 'sheet_1',
    range: 'Summary!A:B',
    values: [['Storage', 300]],
    valueInputOption: 'RAW',
  })) as { updatedRange: string; updatedRows: number };
  assert.equal(appendedRows.updatedRange, 'Summary!A3:B3');
  assert.equal(appendedRows.updatedRows, 1);
});

test('write tools enforce mandatory one-shot approval even when read policy is allow, block scheduled runs, and prevent reuse', { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'halo-gws-gate-'));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });

  let driveCreates = 0;
  mockGoogle(t, {
    respond(url, init) {
      if (url.pathname === '/drive/v3/files' && init?.method === 'POST') {
        driveCreates += 1;
        const body = z.object({ name: z.string() }).parse(JSON.parse(String(init.body)));
        return Response.json({ id: `folder_${driveCreates}`, name: body.name, mimeType: 'application/vnd.google-apps.folder' });
      }
      return undefined;
    },
  });

  let nextCall: { name: string; arguments: Record<string, unknown> } = { name: 'drive__list_files', arguments: {} };
  const model = createModelServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = z.object({ messages: z.object({ role: z.string() }).array() }).parse(JSON.parse(text));
    const finished = body.messages.some((item) => item.role === 'tool');
    const delta = finished
      ? { role: 'assistant', content: '操作已处理。' }
      : {
          role: 'assistant',
          tool_calls: [{ index: 0, id: `call-${randomUUID().slice(0, 8)}`, type: 'function', function: { name: nextCall.name, arguments: JSON.stringify(nextCall.arguments) } }],
        };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify({
      id: 'gws-model',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason: finished ? 'stop' : 'tool_calls' }],
    }) + '\n\ndata: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  assert.ok(address && typeof address === 'object');

  const config = readConfig({ HALO_DATA_DIR: directory, GOOGLE_CLIENT_ID: oauth.clientId, GOOGLE_CLIENT_SECRET: oauth.clientSecret });
  const server = await createServer(config);
  await configureModel(server, { model: 'fixture', api: 'chat-completions', apiKey: 'fake-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });

  async function authorize(service: 'drive' | 'docs' | 'sheets') {
    const start = await server.inject({ method: 'POST', url: `/api/connectors/${service}/authorize`, headers, payload: { service } });
    assert.equal(start.statusCode, 200, start.body);
    const parsed = connectorAuthorizeResponse.parse(start.json());
    assert.equal(parsed.kind, 'popup');
    const cookie = start.cookies[0];
    assert.ok(cookie);
    const callback = await server.inject({
      url: `${googleCallbackPath}?state=${parsed.state}&code=code`,
      cookies: { [cookie.name]: cookie.value },
    });
    assert.equal(callback.statusCode, 303);
    assert.equal(connectorView.parse((await server.inject({ url: `/api/connectors/${service}` })).json()).connection.status, 'connected');
  }

  async function submit(prompt: string) {
    const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: prompt } })).json());
    return run.parse((await server.inject({
      method: 'POST',
      url: `/api/threads/${created.id}/runs`,
      headers,
      payload: { key: randomUUID(), prompt },
    })).json());
  }

  async function waitFor(id: string, predicate: (view: RunView) => boolean) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Run failed');
      if (predicate(view)) return view;
      await setTimeout(40);
    }
    throw new Error('Timed out waiting for run state');
  }

  try {
    await authorize('drive');
    // Set Drive read policy to 'allow'
    const putPerm = await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { drive: 'allow' } });
    assert.equal(putPerm.statusCode, 200, putPerm.body);

    // 1. Read tool executes immediately without prompting when policy is 'allow'
    nextCall = { name: 'drive__list_files', arguments: {} };
    const readRun = await submit('列出云端硬盘文件');
    const readDone = await waitFor(readRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(readDone.accessRequests.length, 0);
    assert.ok(readDone.items.some((item) => item.kind === 'tool' && item.name === 'drive__list_files' && item.state === 'done'));

    // 2. Write tool STILL requires explicit per-call approval even though drive policy is 'allow'
    nextCall = { name: 'drive__create_folder', arguments: { name: 'Approved Folder' } };
    const writeRun = await submit('新建云端硬盘文件夹');
    const parked = await waitFor(writeRun.id, (view) => view.accessRequests.some((entry) => entry.status === 'pending'));
    assert.equal(parked.run.status, 'waiting_approval');
    assert.equal(driveCreates, 0);
    const req = parked.accessRequests[0];
    assert.ok(req);
    assert.equal(req.group, 'drive');
    assert.equal(req.tool, 'drive__create_folder');

    const approved = await server.inject({
      method: 'POST',
      url: `/api/access-requests/${req.id}/decision`,
      headers,
      payload: { decision: 'approved' },
    });
    assert.equal(approved.statusCode, 200);
    const writeDone = await waitFor(writeRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(driveCreates, 1);
    assert.equal(writeDone.accessRequests[0]?.status, 'applied');
    assert.ok(writeDone.items.some((item) => item.kind === 'tool' && item.name === 'drive__create_folder' && item.state === 'done'));

    // 3. Scheduled / trial runs cannot execute external write operations
    const createdSchedule = schedule.parse((await server.inject({
      method: 'POST',
      url: '/api/schedules',
      headers,
      payload: {
        title: 'Scheduled Drive Write',
        prompt: '在云端硬盘新建文件夹',
        time: '09:00',
        period: { kind: 'daily' },
        timezone: 'Asia/Singapore',
        enabled: false,
      },
    })).json());
    nextCall = { name: 'drive__create_folder', arguments: { name: 'Blocked Scheduled Folder' } };
    const trialRun = run.parse((await server.inject({
      method: 'POST',
      url: `/api/schedules/${createdSchedule.id}/runs`,
      headers,
      payload: { key: randomUUID() },
    })).json());
    const trialDone = await waitFor(trialRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(trialDone.accessRequests.length, 0);
    assert.equal(driveCreates, 1);
    const blockedTool = trialDone.items.find((item) => item.kind === 'tool' && item.name === 'drive__create_folder');
    assert.equal(blockedTool?.kind, 'tool');
    assert.equal(blockedTool?.state, 'error');
    assert.match(blockedTool?.text ?? '', /只有用户发起的主对话可以执行外部写入操作/);

    // 4. Setting drive policy to 'deny' blocks write tool without creating an access request
    await server.inject({ method: 'PUT', url: '/api/permissions', headers, payload: { drive: 'deny' } });
    nextCall = { name: 'drive__create_folder', arguments: { name: 'Denied Folder' } };
    const deniedRun = await submit('在禁止权限下新建文件夹');
    const deniedDone = await waitFor(deniedRun.id, (view) => view.run.status === 'succeeded');
    assert.equal(deniedDone.accessRequests.length, 0);
    assert.equal(driveCreates, 1);
    assert.ok(deniedDone.items.some((item) => item.kind === 'tool' && item.name === 'drive__create_folder' && item.state === 'error'));
  } finally {
    await server.close();
    model.closeAllConnections();
    model.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('claimAccess is strictly one-shot and generalized for connector write groups', () => {
  const store = new Store(':memory:');
  try {
    const created = store.createRun({ prompt: '写入文档', requestKey: randomUUID(), trigger: 'manual' });
    const req = store.createAccessRequest({
      runId: created.id,
      taskId: 42,
      group: 'docs',
      tool: 'docs__append_text',
      scope: JSON.stringify({ documentId: 'doc_1', text: 'hello' }),
      digest: 'digest-123',
      expiresAt: Date.now() + 60_000,
    });
    // Cannot claim while still pending
    assert.equal(store.claimAccess(42, 'docs', 'digest-123'), false);
    store.decideAccessRequest(req.id, 'approved');
    // Wrong group or wrong digest cannot claim
    assert.equal(store.claimAccess(42, 'drive', 'digest-123'), false);
    assert.equal(store.claimAccess(42, 'docs', 'wrong-digest'), false);
    // Exact claim succeeds once
    assert.equal(store.claimAccess(42, 'docs', 'digest-123'), true);
    assert.equal(store.accessForTask(42)?.status, 'applied');
    // Second claim (replay/reuse) is rejected
    assert.equal(store.claimAccess(42, 'docs', 'digest-123'), false);
  } finally {
    store.close();
  }
});
