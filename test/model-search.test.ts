import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { readConfig } from '../apps/server/config.ts';
import { searchWithModel } from '../apps/server/models/model-search.ts';

test('real mode uses the model endpoint for web search and accepts only returned source metadata', async (t) => {
  const official = 'https://sqlite.org/wal.html';
  const consulted = 'https://sqlite.org/backup.html';
  const requests: { path?: string; authorization?: string; body: unknown }[] = [];
  const text = `SQLite WAL supports concurrent reads. A text-only link is not evidence: https://example.org/unsupported.`;
  const finalMessage = {
    type: 'message', content: [{ type: 'output_text', text, annotations: [
      { type: 'url_citation', title: 'SQLite WAL', url: official },
      { type: 'url_citation', title: 'Invalid private source', url: 'http://127.0.0.1/private' },
    ] }],
  };
  const fixture = createServer(async (request, response) => {
    request.setEncoding('utf8');
    let input = '';
    for await (const chunk of request) input += chunk;
    requests.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(input) });
    response.setHeader('content-type', 'application/json');
    const calls = requests.length === 1 ? [
      {
        type: 'web_search_call', status: 'completed', action: {
          sources: [{ type: 'url', url: official }, { type: 'url', url: consulted }],
        },
      },
    ] : [];
    response.end(JSON.stringify({ status: 'completed', output: [...calls, finalMessage] }));
  });
  t.after(() => { fixture.close(); });
  const listening = once(fixture, 'listening');
  fixture.listen(0, '127.0.0.1');
  await listening;
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const config = readConfig({
    HALO_DEMO: '0', HALO_MODEL: 'gpt-6-sol',
    OPENAI_API_KEY: 'fixture-token', OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1/`,
  });
  assert.equal(config.demo, false);

  const findings = await searchWithModel(config, 'Find SQLite official documentation.');
  assert.equal(findings.text, text);
  assert.deepEqual(findings.sources.map(({ url, title }) => ({ url, title })), [
    { url: official, title: 'SQLite WAL' }, { url: consulted, title: 'sqlite.org' },
  ]);
  const request = requests[0];
  assert.equal(request?.path, '/v1/responses');
  assert.equal(request?.authorization, 'Bearer fixture-token');
  assert.partialDeepStrictEqual(request?.body, {
    model: 'gpt-6-sol',
    input: 'Find SQLite official documentation.',
    tools: [{ type: 'web_search' }],
    tool_choice: 'required',
    include: ['web_search_call.action.sources'],
    max_tool_calls: 5,
    max_output_tokens: 2400,
    store: false,
  });
  await assert.rejects(searchWithModel(config, 'Try again.'), /未完成原生网页搜索/);
});

test('DeepSeek Flash enables its documented web tools on the Responses endpoint', async (t) => {
  const url = 'https://sqlite.org/wal.html';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(input, 'https://api.deepseek.com/responses');
    const body: unknown = JSON.parse(String(init?.body));
    assert.partialDeepStrictEqual(body, {
      model: 'deepseek-flash', input: 'Find SQLite official documentation.',
      tools: [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }],
      tool_choice: 'auto',
    });
    return Response.json({ status: 'completed', output: [
      { type: 'web_search_call', status: 'completed', kind: 'search', action: {
        type: 'search', queries: ['SQLite WAL'], sources: [{ type: 'url', url, title: 'SQLite WAL' }],
      } },
      { type: 'message', content: [{ type: 'output_text', text: 'SQLite WAL supports concurrent reads.', annotations: [] }] },
    ] });
  });
  const config = readConfig({
    HALO_MODEL: 'deepseek-flash', HALO_MODEL_API: 'chat-completions',
    OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: 'https://api.deepseek.com',
  });
  assert.equal(config.demo, false);
  const findings = await searchWithModel(config, 'Find SQLite official documentation.');
  assert.equal(findings.text, 'SQLite WAL supports concurrent reads.');
  assert.deepEqual(findings.sources.map(({ url, title }) => ({ url, title })), [{ url, title: 'SQLite WAL' }]);
});

test('DeepSeek page reads retain the completed call page as a source without answer annotations', async (t) => {
  const url = 'https://sqlite.org/wal.html';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [
    { type: 'web_search_call', status: 'completed', kind: 'read_link',
      action: { type: 'open_page', url }, page: { url, title: 'SQLite WAL', published_at: null }, signature: 'fixture',
    },
    { type: 'message', content: [{ type: 'output_text', text: 'SQLite WAL page contents.', annotations: [] }] },
  ] }));
  const config = readConfig({
    HALO_MODEL: 'deepseek-flash', OPENAI_API_KEY: 'fixture-key', OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
  });
  assert.equal(config.demo, false);
  const findings = await searchWithModel(config, `Open and read this exact public page: ${url}`);
  assert.deepEqual(findings.sources.map(({ url, title }) => ({ url, title })), [{ url, title: 'SQLite WAL' }]);
});
