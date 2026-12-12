import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { parseFiles } from '../apps/server/attachments/attachments.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { Store } from '../apps/server/storage/store.ts';
import { run, runView, thread } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const fixtureFile = async (name: string) => ({ name, data: (await readFile(new URL(`fixtures/uploads/${name}`, import.meta.url))).toString('base64') });

test('existing attachment databases migrate without losing original files or extracted text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-pdf-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'app.sqlite');
  let store = new Store(path);
  const original = await fixtureFile('sample.pdf');
  const item = store.createRun({ prompt: 'old PDF', trigger: 'manual', requestKey: randomUUID(), files: await parseFiles([original]) });
  const originalId = store.filesForRun(item.id)[0]?.id;
  assert.ok(originalId);
  store.close();
  const old = new DatabaseSync(path);
  old.exec('ALTER TABLE attachments DROP COLUMN pdfScanPages; PRAGMA user_version = 0;');
  old.close();
  store = new Store(path);
  const restored = store.getFile(originalId);
  assert.equal(restored?.data.toString('base64'), original.data);
  assert.match(restored?.text ?? '', /PDF attachment fixture/);
  assert.deepEqual(restored?.pdfScanPages, []);
  const mixed = store.createRun({ prompt: 'new PDF', trigger: 'manual', requestKey: randomUUID(), files: await parseFiles([await fixtureFile('mixed.pdf')]) });
  store.close();
  store = new Store(path);
  try { assert.deepEqual(store.filesForRun(mixed.id)[0]?.pdfScanPages, [2]); }
  finally { store.close(); }
});

test('agent PDF tool handles scans, text-rich charts, provider errors, cancellation and conversation isolation', { timeout: 30_000 }, async (t) => {
  const nativeStarted = Promise.withResolvers<void>();
  let fileId = '';
  let nativeCalls = 0;
  let isolationBlocked = false;
  let providerErrorReported = false;
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body: unknown = JSON.parse(input);
    if (request.url === '/v1/responses') {
      nativeCalls += 1;
      const native = z.object({ input: z.array(z.object({ content: z.tuple([
        z.object({ type: z.literal('input_file'), file_data: z.string() }),
        z.object({ type: z.literal('input_text'), text: z.string() }),
      ]) })) }).parse(body);
      const content = native.input[0]?.content;
      assert.ok(content?.[0].file_data.startsWith('data:application/pdf;base64,'));
      if (content?.[1].text === '取消PDF分析') { nativeStarted.resolve(); return; }
      response.writeHead(content?.[1].text === '供应商不支持PDF' ? 400 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '第 2 页扫描编号 4729；图表收入增长 50%。' }] }] }));
      return;
    }
    const messages = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) }).parse(body).messages;
    const user = messages.findLast((message) => message.role === 'user');
    assert.equal(typeof user?.content, 'string');
    const userText = String(user?.content);
    const prompt = userText.split('\n')[0] ?? '';
    const last = messages.at(-1);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    let delta: object;
    if (last?.role === 'tool') {
      const output = String(last.content);
      if (prompt === '跨会话分析') isolationBlocked = output.includes('附件不属于当前会话');
      else if (prompt === '供应商不支持PDF') providerErrorReported = output.includes('HTTP 400');
      else assert.match(output, /4729.*50%/);
      delta = { role: 'assistant', content: prompt === '供应商不支持PDF' ? '视觉内容未读取，供应商不支持此请求。' : 'PDF 处理完成。' };
    } else {
      if (userText.includes('用户附件')) {
        const files = z.array(z.object({ id: z.uuid(), preview: z.string(), pdfScanPages: z.array(z.number()), visualTool: z.literal('analyze_pdf') })).parse(JSON.parse(userText.split('\n').at(-1) ?? ''));
        assert.ok(files[0]); fileId = files[0].id;
        if (prompt === '分析扫描PDF') assert.deepEqual(files[0].pdfScanPages, [2]);
        if (prompt === '分析有文字PDF的图表') { assert.deepEqual(files[0].pdfScanPages, []); assert.match(files[0].preview, /Revenue report/); }
      }
      assert.ok(fileId);
      delta = { role: 'assistant', tool_calls: [{ index: 0, id: `pdf-${nativeCalls}`, type: 'function', function: { name: 'analyze_pdf', arguments: JSON.stringify({ id: fileId, question: prompt }) } }] };
    }
    response.write(`data: ${JSON.stringify({ id: 'pdf-routing', object: 'chat.completion.chunk', created: 1, model: 'pdf-model', choices: [{ index: 0, delta, finish_reason: last?.role === 'tool' ? 'stop' : 'tool_calls' }] })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const dir = await mkdtemp(join(tmpdir(), 'halo-pdf-routing-'));
  const server = await createServer(readConfig({ HALO_DATA_DIR: join(dir, 'data'), HALO_WORKSPACE_DIR: join(dir, 'workspace') }));
  await configureModel(server, { model: 'pdf-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, tools: true });
  t.after(async () => { await server.close(); fixture.close(); fixture.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  const first = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'PDF' } })).json());
  async function submit(threadId: string, prompt: string, name?: string) {
    const response = await server.inject({ method: 'POST', url: `/api/threads/${threadId}/runs`, headers, payload: { key: randomUUID(), prompt, files: name ? [await fixtureFile(name)] : [] } });
    assert.equal(response.statusCode, 202, response.body);
    return run.parse(response.json());
  }
  async function wait(id: string, status = 'succeeded') {
    for (let attempt = 0; attempt < 150; attempt++) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Run failed');
      if (view.run.status === status) return view;
      await setTimeout(40);
    }
    throw new Error('PDF task did not finish');
  }
  await wait((await submit(first.id, '分析扫描PDF', 'mixed.pdf')).id);
  await wait((await submit(first.id, '分析有文字PDF的图表', 'chart.pdf')).id);
  assert.equal(nativeCalls, 2);
  const other = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: 'Other' } })).json());
  await wait((await submit(other.id, '跨会话分析')).id);
  assert.ok(isolationBlocked);
  assert.equal(nativeCalls, 2, 'Another conversation must not send this file to a provider');
  const failed = await wait((await submit(first.id, '供应商不支持PDF')).id);
  assert.ok(providerErrorReported);
  assert.ok(failed.items.some((item) => item.kind === 'message' && item.role === 'assistant' && item.text.includes('视觉内容未读取')));
  const cancelling = await submit(first.id, '取消PDF分析');
  await nativeStarted.promise;
  assert.equal((await server.inject({ method: 'POST', url: `/api/runs/${cancelling.id}/cancel`, headers })).statusCode, 202);
  await wait(cancelling.id, 'cancelled');
});
