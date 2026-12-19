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

test('server errors preserve filenames and translate field labels and limits', () => {
  assert.equal(translate('en', '不支持 报表$&.xyz 的文件格式。'), 'Unsupported file format for 报表$&.xyz.');
  assert.equal(translate('en', '请填写 AWS 区域。'), 'Enter AWS region.');
  assert.equal(translate('en', '每个工作台最多启用 50 条持续关注。'), 'Each workspace can have up to 50 active watches.');
  assert.equal(translate('zh-CN', '数据.txt 没有可读取的文字。'), '数据.txt 没有可读取的文字。');
});

test('English covers the UI, contracts and server errors without stale keys', () => {
  const used = new Set<string>();
  for (const directory of ['apps/web', 'packages/contracts', 'apps/server']) {
    const root = new URL(`../${directory}/`, import.meta.url);
    for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(path) || path === 'i18n/locales/en.ts') continue;
      const source = ts.createSourceFile(path, readFileSync(new URL(path, root), 'utf8'), ts.ScriptTarget.Latest, true);
      function visit(node: ts.Node, inError = false): void {
        const error = inError || (ts.isNewExpression(node) && node.expression.getText() === 'HttpError')
          || (ts.isCallExpression(node) && node.expression.getText() === 'required');
        let key: string | undefined;
        if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
          key = ts.isJsxText(node) ? node.text.trim() : node.text.trimEnd();
        } else if (error && ts.isTemplateExpression(node)) {
          key = node.head.text + node.templateSpans.map((span) => '{detail}' + span.literal.text).join('');
        }
        if (key) {
          used.add(key);
          if ((directory !== 'apps/server' || error || path === 'errors.ts') && /\p{Script=Han}/u.test(key)) {
            assert.ok(Object.hasOwn(english, key), `${directory}/${path}: missing translation for ${key}`);
          }
        }
        ts.forEachChild(node, (child) => visit(child, error));
      }
      visit(source);
    }
  }
  assert.deepEqual(Object.keys(english).filter((key) => !used.has(key)), []);
});
