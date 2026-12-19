import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpConnectorHost } from '../apps/server/connectors/mcp-host.ts';

test('Gmail extracts visible HTML text and skips unterminated script and style blocks', async (t) => {
  const host = new McpConnectorHost((_service, action) => action('fixture'));
  t.after(() => host.close());
  let parts: string[] = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'abc', threadId: 'thread',
    payload: {
      mimeType: 'multipart/mixed',
      parts: parts.map((html) => ({ mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } })),
    },
  }));
  async function read(...html: string[]) {
    parts = html;
    return JSON.parse(await host.callTool('gmail', 'get_message', { id: 'abc' }));
  }

  const visible = await read('<p>A &amp; B</p><STYLE media="all">hidden</style ><br/>C<ScRiPt>if (a < b) x()</SCRIPT>D');
  assert.equal(visible.text, 'A & B\n\nCD');
  for (const tag of ['script', 'style']) {
    const message = await read('before' + ('<' + tag + '>hidden').repeat(5000));
    assert.equal(message.totalCharacters, 6);
    assert.equal(message.text, 'before');
  }

  const limit = 1024 * 1024;
  const full = await read('a'.repeat(limit));
  assert.equal(full.totalCharacters, limit);
  assert.equal(full.nextOffset, 8000);
  assert.equal(full.truncated, false);
  const capped = await read('a'.repeat(limit - 2), 'bcdef', 'extra');
  assert.equal(capped.totalCharacters, limit + 1); // Separator between MIME parts.
  assert.equal(capped.truncated, true);
});
