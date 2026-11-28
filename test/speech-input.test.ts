import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MESSAGE_LIMIT, speechDraft } from '../apps/web/speech/use-speech-input.ts';

const final = (transcript: string) => ({ isFinal: true, 0: { transcript } });
const interim = (transcript: string) => ({ isFinal: false, 0: { transcript } });

test('speech snapshots replace interim text and never duplicate confirmed results', () => {
  const base = '已有草稿';
  assert.equal(speechDraft(base, [interim('你好')]).preview, '已有草稿\n你好');
  assert.equal(speechDraft(base, [interim('你好世界')]).preview, '已有草稿\n你好世界');
  const results = [final('你好世界。'), interim('继续说话')];
  assert.deepEqual(speechDraft(base, results), {
    final: '已有草稿\n你好世界。', preview: '已有草稿\n你好世界。继续说话', full: false,
  });
  assert.equal(speechDraft(base, [final('你好世界。'), final('继续说话。')]).final, '已有草稿\n你好世界。继续说话。');
});

test('unconfirmed or retracted speech leaves the original draft intact', () => {
  assert.equal(speechDraft('草稿', [interim('待确认')]).final, '草稿');
  assert.deepEqual(speechDraft('草稿', []), { final: '草稿', preview: '草稿', full: false });
  assert.equal(speechDraft('', [final('你好')]).final, '你好');
  assert.equal(speechDraft('草稿\n', [final('你好')]).final, '草稿\n你好');
});

test('speech respects the composer limit without dropping the original draft', () => {
  const base = '字'.repeat(MESSAGE_LIMIT - 3);
  const result = speechDraft(base, [final('你好世界')]);
  assert.equal(result.full, true);
  assert.equal(result.final.length, MESSAGE_LIMIT);
  assert.ok(result.final.startsWith(base));
  const preview = speechDraft(base, [interim('你好世界')]);
  assert.equal(preview.preview.length, MESSAGE_LIMIT);
  assert.equal(preview.final, base);
});
