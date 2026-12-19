import assert from 'node:assert/strict';
import test from 'node:test';
import { oauthMaxBytes, readBoundedJson } from '../apps/server/connectors/bounded-json.ts';

test('JSON byte limit allows split UTF-8 at the boundary and cancels oversized streams', async () => {
  const bytes = Buffer.from('"好"');
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2));
      controller.enqueue(bytes.subarray(2));
      controller.close();
    },
  }));
  assert.equal(await readBoundedJson(response, bytes.length), '好');
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(oauthMaxBytes, 32));
      controller.enqueue(bytes);
    },
    cancel() { cancelled = true; },
  }), { headers: { 'content-length': '1' } });
  await assert.rejects(readBoundedJson(oversized, oauthMaxBytes), /响应过大/);
  assert.ok(cancelled);
  assert.equal(oversized.body?.locked, false);
});

test('nesting is bounded before recursive schemas and ignores escaped string content', async () => {
  const text = JSON.stringify({ text: '"[{'.repeat(100) });
  assert.deepEqual(await readBoundedJson(new Response(text)), JSON.parse(text));
  const deep = '['.repeat(65) + ']'.repeat(65);
  await assert.rejects(readBoundedJson(new Response(deep)), /嵌套过深/);
  await assert.rejects(readBoundedJson(new Response('x'.repeat(5 * 1024 * 1024 + 1))), /响应过大/);
});
