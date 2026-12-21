import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerLanguages } from '../apps/web/settings/answer-languages.ts';

test('switching presets keeps the saved language and an explicit unset choice', () => {
  for (const saved of ['', '日本語', '简体中文', 'English']) {
    for (const draft of ['English', '简体中文', '', saved]) {
      const options = answerLanguages(saved, draft);
      assert.ok(options.includes(saved));
      assert.ok(options.includes(''));
      assert.equal(options.length, new Set(options).size);
      assert.deepEqual(options.slice(-2), ['简体中文', 'English']);
    }
  }
});

test('a preference refresh keeps both the new saved value and a custom draft selectable', () => {
  assert.deepEqual(answerLanguages('Deutsch', '日本語'), ['', 'Deutsch', '日本語', '简体中文', 'English']);
});
