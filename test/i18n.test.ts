import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import ts from '@typescript/typescript6';
import { defaultLocale, getLocale, parseLocale, setLocale, t, translate } from '../apps/web/i18n/index.ts';
import { english } from '../apps/web/i18n/locales/en.ts';

test('interface language defaults to Chinese and rejects unsupported stored values', () => {
  for (const value of [null, undefined, '', '{}', 'fr', 'en-US', 1]) {
    assert.equal(parseLocale(value), defaultLocale);
  }
  assert.equal(parseLocale('zh-CN'), 'zh-CN');
  assert.equal(parseLocale('en'), 'en');
});

test('translations preserve parameters, unknown messages, and repeat-announcement whitespace', () => {
  assert.equal(translate('en', '设置'), 'Settings');
  assert.equal(translate('zh-CN', '设置'), '设置');
  assert.equal(translate('en', '确定删除「{title}」及相关任务和报告吗？删除后无法从工作台恢复。', { title: '<script>用户输入</script>' }),
    'Delete “<script>用户输入</script>” and its tasks and reports? This cannot be undone in the workspace.');
  assert.equal(translate('en', 'unknown {value}'), 'unknown {value}');
  assert.equal(translate('en', 'constructor'), 'constructor');
  assert.equal(translate('en', '已复制\u00a0'), 'Copied\u00a0');
  for (const [source, translation] of Object.entries(english)) {
    const parameters = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    assert.deepEqual(parameters(translation), parameters(source), source);
    assert.ok(translation.trim(), source);
  }
});

test('language still applies when browser storage is unavailable', () => {
  // Node has no browser storage or document; switching must remain safe.
  assert.equal(setLocale('en'), false);
  assert.equal(getLocale(), 'en');
  assert.equal(t('界面语言'), 'Interface language');
  setLocale(defaultLocale);
  assert.equal(t('界面语言'), '界面语言');
});

test('all Chinese UI messages have English translations', () => {
  const root = new URL('../apps/web/', import.meta.url);
  for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(ts|tsx)$/.test(path) && !path.startsWith('i18n/locales/'))) {
    const source = ts.createSourceFile(path, readFileSync(new URL(path, root), 'utf8'), ts.ScriptTarget.Latest, true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    function visit(node: ts.Node): void {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) && /\p{Script=Han}/u.test(node.text)) {
        const key = ts.isJsxText(node) ? node.text.trim() : node.text.trimEnd();
        assert.ok(Object.hasOwn(english, key), `${path}: missing English translation for ${node.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});
