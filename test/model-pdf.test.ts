import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { ModelEndpointConfig } from '../apps/server/models/endpoint.ts';
import { analyzePdfWithModel } from '../apps/server/models/model-pdf.ts';

const file = { name: 'scanned.pdf', data: await readFile(new URL('fixtures/uploads/scanned.pdf', import.meta.url)) };
const answer = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '第 1 页：HALO SCAN 4729。营收增长 50%。' }] }] };

test('PDF analysis sends the original inline PDF to the configured Responses endpoint and supports cancellation', async (t) => {
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const fixture = createServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    assert.equal(request.url, '/v1/responses');
    assert.equal(request.headers.authorization, 'Bearer fixture-key');
    assert.partialDeepStrictEqual(JSON.parse(input), {
      model: 'pdf-model', max_output_tokens: 4096, store: false,
      input: [{ role: 'user', content: [
        { type: 'input_file', filename: file.name, file_data: `data:application/pdf;base64,${file.data.toString('base64')}` },
        { type: 'input_text', text: '读出扫描编号和图表。' },
      ] }],
    });
    calls += 1;
    if (calls === 2) { started.resolve(); return; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(answer));
  });
  t.after(() => { fixture.close(); fixture.closeAllConnections(); });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const config = { model: 'pdf-model', openai: { apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'chat-completions' } } satisfies ModelEndpointConfig;
  assert.equal(await analyzePdfWithModel(config, file, '读出扫描编号和图表。'), answer.output[0]?.content[0]?.text);
  const controller = new AbortController();
  const pending = analyzePdfWithModel(config, file, '读出扫描编号和图表。', controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('DeepSeek uses rich-layout upload, a bounded expiry, file_id input, and cleanup after success or failure', async (t) => {
  const config = { model: 'deepseek-flash', openai: { apiKey: 'fixture-key', baseUrl: 'https://api.deepseek.com/v1', api: 'responses' } } satisfies ModelEndpointConfig;
  const calls: string[] = [];
  let fail = false;
  let callSignal: AbortSignal | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method} ${url}`);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
    if (init?.method === 'DELETE') {
      assert.ok(init.signal && !init.signal.aborted, 'Cleanup must not inherit the cancelled analysis signal');
      return Response.json({ deleted: true });
    }
    if (url.endsWith('/files')) {
      assert.ok(init?.body instanceof FormData);
      const form = init.body;
      assert.equal(form.get('purpose'), 'rich_layout_recognition');
      assert.ok([...form.keys()].indexOf('purpose') < [...form.keys()].indexOf('file'));
      assert.equal(form.get('expires_after[anchor]'), 'created_at');
      assert.equal(form.get('expires_after[seconds]'), '3600');
      const upload = form.get('file');
      assert.ok(upload instanceof File);
      assert.equal(upload.type, 'application/pdf');
      assert.deepEqual(Buffer.from(await upload.arrayBuffer()), file.data);
      return Response.json({ id: 'file-api-fixture' });
    }
    assert.equal(url, 'https://api.deepseek.com/v1/responses');
    assert.partialDeepStrictEqual(JSON.parse(String(init?.body)), {
      input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-api-fixture' }, { type: 'input_text', text: '分析图表' }] }],
    });
    callSignal = init?.signal ?? undefined;
    return fail ? Response.json({ error: 'private provider details' }, { status: 400 }) : Response.json(answer);
  });
  assert.match(await analyzePdfWithModel(config, file, '分析图表'), /4729/);
  fail = true;
  await assert.rejects(analyzePdfWithModel(config, file, '分析图表'), /HTTP 400.*Responses API/);
  assert.equal(calls.filter((call) => call.startsWith('DELETE ')).length, 2);
  assert.ok(callSignal);
  assert.deepEqual(calls.slice(0, 3), [
    'POST https://api.deepseek.com/v1/files', 'POST https://api.deepseek.com/v1/responses', 'DELETE https://api.deepseek.com/v1/files/file-api-fixture',
  ]);
});

test('PDF analysis rejects incomplete, refused, malformed and unsupported results without inventing text', async (t) => {
  const config = { model: 'gpt-6-sol', openai: { apiKey: 'fixture-key', baseUrl: 'https://api.openai.com/v1', api: 'responses' } } satisfies ModelEndpointConfig;
  let payload: unknown;
  t.mock.method(globalThis, 'fetch', async () => Response.json(payload));
  for (payload of [
    { ...answer, status: 'incomplete' },
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] },
    { status: 'completed', output: [] },
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '  ' }] }] },
    { output_text: 'unverified' },
  ]) await assert.rejects(analyzePdfWithModel(config, file, '分析'), /未完成|未返回/);
  t.mock.method(globalThis, 'fetch', async () => new Response('not JSON'));
  await assert.rejects(analyzePdfWithModel(config, file, '分析'), /响应格式无效/);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 415 }));
  await assert.rejects(analyzePdfWithModel(config, file, '分析'), /HTTP 415/);
});
