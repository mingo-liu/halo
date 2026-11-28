import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { defaultAppearance, parseAppearance } from '../apps/web/settings/appearance.ts';

test('appearance rejects invalid stored values and restores a valid browser choice before rendering', () => {
  for (const value of [null, '{', 'null', '{}', '{"mode":"evil","color":"blue"}']) {
    assert.deepEqual(parseAppearance(value), defaultAppearance);
  }
  const saved = JSON.stringify({ mode: 'dark', color: 'purple' });
  assert.deepEqual(parseAppearance(saved), { mode: 'dark', color: 'purple' });
  const html = readFileSync(new URL('../apps/web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/appearance.js"><\/script>/);
  assert.doesNotMatch(html, /<script>/);
  const script = readFileSync(new URL('../apps/web/public/appearance.js', import.meta.url), 'utf8');
  const meta = { content: 'light dark' };
  const dataset: Record<string, string> = {};
  runInNewContext(script, { localStorage: { getItem: () => saved }, document: { querySelector: () => meta, documentElement: { dataset } } });
  assert.equal(meta.content, 'dark');
  assert.equal(dataset.theme, 'purple');
  assert.doesNotThrow(() => runInNewContext(script, { localStorage: { getItem() { throw new Error('blocked'); } } }));
});
