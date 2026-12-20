import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { OAuthStateStore } from '../apps/server/connectors/auth/oauth-state.ts';
import { CONNECTOR_TOOLS, catalogTool } from '../apps/server/connectors/catalog.ts';
import { TokenRefresh } from '../apps/server/connectors/token-lifecycle.ts';
import {
  CONNECTOR_WRITE_TOOL_NAMES, driveCreateTextFileArgs, feishuSendMessageArgs,
  figmaExportNodeImageArgs, sheetsAppendRowsArgs, sheetsUpdateRangeArgs,
} from '../packages/contracts/connectors.ts';

test('catalog write tools and model enum choices match the validated contracts', () => {
  const writes = CONNECTOR_TOOLS.filter((tool) => tool.mode === 'write');
  assert.deepEqual(new Set(writes.map((tool) => tool.haloName)), CONNECTOR_WRITE_TOOL_NAMES);
  for (const [name, field, options] of [
    ['drive__create_text_file', 'mimeType', driveCreateTextFileArgs.shape.mimeType.unwrap().options],
    ['sheets__update_range', 'valueInputOption', sheetsUpdateRangeArgs.shape.valueInputOption.unwrap().options],
    ['sheets__append_rows', 'valueInputOption', sheetsAppendRowsArgs.shape.valueInputOption.unwrap().options],
    ['figma__export_node_image', 'format', figmaExportNodeImageArgs.shape.format.unwrap().options],
    ['feishu__send_message', 'receiveIdType', feishuSendMessageArgs.shape.receiveIdType.options],
  ] as const) {
    const schema = z.object({ properties: z.record(z.string(), z.unknown()) }).parse(catalogTool(name)?.parameters);
    assert.deepEqual(z.object({ enum: z.array(z.string()) }).parse(schema.properties[field]).enum, options, name);
  }
});

test('duplicate cookies cannot consume a state and valid callbacks cannot replay it', () => {
  const store = new OAuthStateStore<number>({
    provider: 'test', callbackUrl: 'https://example.org/', busy: 'busy', denied: 'denied', expired: 'expired',
  });
  const state = store.begin(42);
  const cookie = store.cookie(state).split(';')[0];
  const query = { state, code: 'code' };
  assert.throws(() => store.consume(query, [cookie, cookie].join('; ')), /expired/);
  assert.deepEqual(store.consume(query, cookie), { pending: 42, code: 'code' });
  assert.throws(() => store.consume(query, cookie), /expired/);
});

test('refresh shares work for one credential, isolates rotations and permits retry', async () => {
  const refresh = new TokenRefresh<string>();
  const first = refresh.run('old', async () => { throw new Error('offline'); });
  assert.equal(refresh.run('old', async () => 'duplicate'), first);
  const next = refresh.run('new', async () => 'rotated');
  await assert.rejects(first, /offline/);
  assert.equal(await next, 'rotated');
  assert.equal(await refresh.run('old', async () => 'retry'), 'retry');
});
