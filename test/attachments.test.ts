import { configureModel } from './fixtures/model-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createModelServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { parseFiles } from '../apps/server/attachments/attachments.ts';
import { readConfig } from '../apps/server/config.ts';
import { createServer } from '../apps/server/http.ts';
import { HttpError } from '../apps/server/errors.ts';
import { history, MAX_FILE_BYTES, run, runView, thread, uploadFile } from '../packages/contracts/index.ts';
import type { RunView, UploadFile } from '../packages/contracts/index.ts';

const headers = { 'x-halo-request': '1' };
const fixtureFile = async (name: string): Promise<UploadFile> => ({ name, data: (await readFile(new URL(`fixtures/uploads/${name}`, import.meta.url))).toString('base64') });
const textFile = (name: string, text: string): UploadFile => ({ name, data: Buffer.from(text).toString('base64') });

test('file parsers extract PDF, Word and UTF-8 code and reject invalid files', async () => {
  assert.ok(uploadFile.safeParse({ name: 'large.png', data: Buffer.alloc(MAX_FILE_BYTES).toString('base64') }).success, 'Large valid base64 must not overflow the validator stack');
  assert.equal(uploadFile.safeParse({ name: 'bad.txt', data: 'A===' }).success, false);
  const parsed = await parseFiles([await fixtureFile('sample.pdf'), await fixtureFile('sample.docx'), textFile('main.go', 'package main\n// 中文代码'), await fixtureFile('sample.png')]);
  assert.match(parsed[0]?.text ?? '', /PDF attachment fixture/);
  assert.match(parsed[1]?.text ?? '', /DOCX attachment fixture/);
  assert.match(parsed[2]?.text ?? '', /中文代码/);
  assert.equal(parsed[3]?.mediaType, 'image/png');
  const pdfs = await parseFiles([await fixtureFile('scanned.pdf'), await fixtureFile('mixed.pdf'), await fixtureFile('chart.pdf')]);
  assert.equal(pdfs[0]?.text.trim(), '');
  assert.deepEqual(pdfs[0]?.pdfScanPages, [1]);
  assert.match(pdfs[1]?.text ?? '', /PDF text page retained locally/);
  assert.deepEqual(pdfs[1]?.pdfScanPages, [2]);
  assert.match(pdfs[2]?.text ?? '', /Revenue report with chart/);
  assert.deepEqual(pdfs[2]?.pdfScanPages, [], 'A chart question must use visual analysis even when the page has text');
  for (const file of [textFile('bad.exe', 'invalid'), textFile('bad.png', '<script>invalid</script>'), textFile('bad.pdf', 'not a PDF'), { name: 'bad.txt', data: Buffer.from([255, 254, 0]).toString('base64') }]) {
    await assert.rejects(parseFiles([file]), (error) => error instanceof HttpError && error.statusCode === 415);
  }
  await assert.rejects(parseFiles([textFile('bad.docx', 'not a Word document')]), (error) => error instanceof HttpError && error.statusCode === 422);
  await assert.rejects(parseFiles([{ name: 'large.txt', data: Buffer.alloc(MAX_FILE_BYTES + 1).toString('base64') }]), (error) => error instanceof HttpError && error.statusCode === 413);
  await assert.rejects(parseFiles(Array.from({ length: 5 }, () => ({ name: 'total.txt', data: Buffer.alloc(4.1 * 1024 * 1024).toString('base64') }))), (error) => error instanceof HttpError && error.statusCode === 413);
});

test('attachments reach the model, remain readable after reopen and retry, and are deleted with their conversation', { timeout: 30_000 }, async (t) => {
  const cancelled = Promise.withResolvers<void>();
  let cancellationSeen = false;
  let fileId = '';
  let sawImage = false;
  let sawTail = false;
  let blockedOtherThread = false;
  const fixture = createModelServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    const body = z.object({ messages: z.array(z.object({ role: z.string(), content: z.unknown() })) }).parse(JSON.parse(input));
    const user = body.messages.findLast((message) => message.role === 'user');
    const parts = z.array(z.object({ type: z.string(), text: z.string().optional(), image_url: z.object({ url: z.string() }).optional() })).safeParse(user?.content);
    const text = typeof user?.content === 'string' ? user.content : parts.success ? parts.data.find((part) => part.type === 'text')?.text ?? '' : '';
    const last = body.messages.at(-1);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    function emit(delta: object, finish: string | null) {
      response.write(`data: ${JSON.stringify({ id: 'upload-test', object: 'chat.completion.chunk', created: 1, model: 'upload-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    }
    if (last?.role === 'tool') {
      const result = String(last.content);
      if (text.startsWith('跨会话')) {
        blockedOtherThread = result.includes('附件不属于当前会话');
      } else {
        sawTail = result.includes('TAIL_MARKER');
      }
      emit({ role: 'assistant', content: '附件处理完成。' }, 'stop');
    } else if (text.startsWith('等待取消') && !cancellationSeen) {
      cancellationSeen = true;
      emit({ role: 'assistant', content: '正在读取附件…' }, null);
      cancelled.resolve();
      return;
    } else if (text.startsWith('读取全部附件') || text.startsWith('跨会话')) {
      if (text.startsWith('读取全部附件')) {
        const metadata = z.array(z.object({ id: z.uuid(), name: z.string(), preview: z.string() })).parse(JSON.parse(text.split('\n').at(-1) ?? ''));
        fileId = metadata.find((file) => file.name === 'notes.txt')?.id ?? '';
        assert.ok(fileId);
        assert.ok(metadata.some((file) => file.preview.includes('PDF attachment fixture')));
        assert.ok(metadata.some((file) => file.preview.includes('DOCX attachment fixture')));
        sawImage = parts.success && parts.data.some((part) => part.type === 'image_url' && part.image_url?.url.startsWith('data:image/png;base64,'));
      }
      emit({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-file-call', type: 'function', function: { name: 'read_attachment', arguments: JSON.stringify({ id: fileId, offset: text.startsWith('跨会话') ? 0 : 8000 }) } }] }, 'tool_calls');
    } else {
      emit({ role: 'assistant', content: '附件重试完成。' }, 'stop');
    }
    response.end('data: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const directory = await mkdtemp(join(tmpdir(), 'halo-uploads-'));
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') });
  let server = await createServer(config);
  await configureModel(server, { model: 'upload-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  t.after(async () => { await server.close(); fixture.close(); fixture.closeAllConnections(); await rm(directory, { recursive: true, force: true }); });
  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '上传附件' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const files = [textFile('notes.txt', 'A'.repeat(9000) + 'TAIL_MARKER'), textFile('main.go', 'package main'), await fixtureFile('sample.pdf'), await fixtureFile('sample.docx'), await fixtureFile('sample.png')];
  const payload = { key: randomUUID(), prompt: '读取全部附件', files };
  const submitted = await server.inject({ method: 'POST', url, headers, payload });
  assert.equal(submitted.statusCode, 202, submitted.body);
  const item = run.parse(submitted.json());
  async function waitFor(id: string, status: string): Promise<RunView> {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const view = runView.parse((await server.inject({ url: `/api/runs/${id}` })).json());
      assert.notEqual(view.run.status, 'failed', view.run.error ?? 'Run failed');
      if (view.run.status === status) return view;
      await setTimeout(50);
    }
    throw new Error(`Task did not reach ${status}`);
  }
  const done = await waitFor(item.id, 'succeeded');
  assert.ok(sawImage, 'The image bytes must reach the model as an image content part');
  assert.ok(sawTail, 'The model must be able to read beyond the initial document preview');
  const message = done.items.find((entry) => entry.kind === 'message' && entry.role === 'user');
  assert.ok(message?.kind === 'message');
  assert.equal(message.attachments?.length, 5);
  const image = message.attachments?.find((file) => file.name === 'sample.png');
  assert.ok(image);
  const download = await server.inject({ url: `/api/attachments/${image.id}` });
  assert.equal(download.statusCode, 200);
  assert.deepEqual(download.rawPayload, await readFile(new URL('fixtures/uploads/sample.png', import.meta.url)));
  assert.match(download.headers['content-disposition'] ?? '', /^attachment;/);
  const inline = await server.inject({ url: `/api/attachments/${image.id}?inline=1` });
  assert.match(inline.headers['content-disposition'] ?? '', /^inline;/);
  assert.match(inline.headers['content-type'] ?? '', /image\/png/);
  assert.equal(run.parse((await server.inject({ method: 'POST', url, headers, payload })).json()).id, item.id);
  assert.equal((await server.inject({ method: 'POST', url, headers, payload: { ...payload, files: [textFile('notes.txt', 'different')] } })).statusCode, 409);
  for (const invalid of [[{ name: '../secret.txt', data: 'YQ==' }], Array.from({ length: 6 }, () => textFile('note.txt', 'hello')), [{ name: 'note.txt', data: '!!!=' }]]) {
    assert.equal((await server.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '无效上传', files: invalid } })).statusCode, 400);
  }
  assert.equal((await server.inject({ method: 'POST', url, payload })).statusCode, 403);
  const other = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '其他会话' } })).json());
  const cross = run.parse((await server.inject({ method: 'POST', url: `/api/threads/${other.id}/runs`, headers, payload: { key: randomUUID(), prompt: '跨会话读取附件' } })).json());
  await waitFor(cross.id, 'succeeded');
  assert.ok(blockedOtherThread);
  const waiting = run.parse((await server.inject({ method: 'POST', url, headers, payload: { key: randomUUID(), prompt: '等待取消后重试', files: [files[1]] } })).json());
  await cancelled.promise;
  await server.inject({ method: 'POST', url: `/api/runs/${waiting.id}/cancel`, headers });
  await waitFor(waiting.id, 'cancelled');
  const retried = await server.inject({ method: 'POST', url: `/api/runs/${waiting.id}/retry`, headers, payload: { key: randomUUID() } });
  assert.equal(retried.statusCode, 202);
  const retry = await waitFor(run.parse(retried.json()).id, 'succeeded');
  assert.ok(retry.items.some((entry) => entry.kind === 'message' && entry.attachments?.some((file) => file.name === 'main.go')));
  await server.close();
  server = await createServer(config);
  const restored = history.parse((await server.inject({ url: `/api/threads/${created.id}/messages` })).json());
  assert.ok(restored.items.some((entry) => entry.kind === 'message' && entry.attachments?.some((file) => file.id === image.id)));
  assert.equal((await server.inject({ url: `/api/attachments/${image.id}` })).statusCode, 200);
  assert.equal((await server.inject({ method: 'DELETE', url: `/api/threads/${created.id}`, headers })).statusCode, 200);
  assert.equal((await server.inject({ url: `/api/attachments/${image.id}` })).statusCode, 404);
});

test('POST /api/threads/:id/runs checks idempotency and default model before parsing attachments', { timeout: 20_000 }, async (t) => {
  const fixture = createModelServer(async (request, response) => {
    for await (const _chunk of request) { /* drain */ }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'precheck-test', object: 'chat.completion.chunk', created: 1, model: 'precheck-model', choices: [{ index: 0, delta: { role: 'assistant', content: '完成。' }, finish_reason: 'stop' }] })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const address = fixture.address();
  assert.ok(address && typeof address === 'object');
  const directory = await mkdtemp(join(tmpdir(), 'halo-upload-precheck-'));
  const config = readConfig({ HALO_DATA_DIR: join(directory, 'data'), HALO_WORKSPACE_DIR: join(directory, 'workspace') });
  let parseCalls = 0;
  const server = await createServer(config, {
    parseFiles: async (files) => {
      parseCalls += 1;
      return parseFiles(files);
    },
  });
  t.after(async () => {
    await server.close();
    fixture.close();
    fixture.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  });

  const created = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '前置检查' } })).json());
  const other = thread.parse((await server.inject({ method: 'POST', url: '/api/threads', headers, payload: { title: '其他会话' } })).json());
  const url = `/api/threads/${created.id}/runs`;
  const pdf = await fixtureFile('sample.pdf');

  // Missing default model must reject with 409 before invoking attachment parsing.
  const noModel = await server.inject({
    method: 'POST',
    url,
    headers,
    payload: { key: randomUUID(), prompt: '无默认模型', files: [textFile('bad.docx', 'not a Word document')] },
  });
  assert.equal(noModel.statusCode, 409, noModel.body);
  assert.equal(parseCalls, 0);

  // Configure default model and submit a normal attachment run.
  await configureModel(server, { model: 'precheck-model', api: 'chat-completions', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}/v1` });
  const payload = { key: randomUUID(), prompt: '解析 PDF', files: [pdf] };
  const submitted = await server.inject({ method: 'POST', url, headers, payload });
  assert.equal(submitted.statusCode, 202, submitted.body);
  assert.equal(parseCalls, 1);
  const first = run.parse(submitted.json());

  // Duplicate requestKey with identical payload returns the existing run without re-parsing.
  const duplicate = await server.inject({ method: 'POST', url, headers, payload });
  assert.equal(duplicate.statusCode, 202, duplicate.body);
  assert.equal(run.parse(duplicate.json()).id, first.id);
  assert.equal(parseCalls, 1);

  // Conflicting duplicate requestKey (different file, prompt, or thread) rejects with 409 without re-parsing.
  assert.equal((await server.inject({ method: 'POST', url, headers, payload: { ...payload, files: [textFile('other.txt', 'different')] } })).statusCode, 409);
  assert.equal((await server.inject({ method: 'POST', url, headers, payload: { ...payload, prompt: '不同提示词' } })).statusCode, 409);
  assert.equal((await server.inject({ method: 'POST', url: `/api/threads/${other.id}/runs`, headers, payload })).statusCode, 409);
  assert.equal(parseCalls, 1);
});
