import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ts from '@typescript/typescript6';
import { defaultLocale, setLocale, translate } from '../apps/web/i18n/index.ts';
import { providerMessage, translateProviderMessage } from '../apps/web/i18n/provider-messages.ts';
import { providerMessages } from '../apps/web/i18n/locales/providers.ts';
import { english } from '../apps/web/i18n/locales/en.ts';

test('provider login prompts and options follow the selected interface language', () => {
  const cases = [
    ['Select OpenAI Codex login method:', '选择 OpenAI Codex 的登录方式：'],
    ['Browser login (default)', '浏览器登录（默认）'],
    ['Device code login (headless)', '设备码登录（无需本机浏览器）'],
    ['A browser window should open. Complete login to finish.', '请点击“打开授权页面”，在浏览器中完成登录。'],
    ['Complete login in your browser, or paste the authorization code / redirect URL here:', '在浏览器中完成登录，或在此粘贴授权码／完整回调地址：'],
    ['Sign in with Kimi Code', '使用 Kimi Code 登录'],
    ['Continue with ChatGPT', '使用 ChatGPT 继续'],
    ['Sign in to Radius:', '登录 Radius：'],
    ['Select Amazon Bedrock authentication method:', '选择 Amazon Bedrock 的认证方式：'],
    ['Select Google Vertex AI authentication method:', '选择 Google Vertex AI 的认证方式：'],
    ['Enter Google Cloud API key', '请输入 Google Cloud API Key'],
    ['Enter Hugging Face token', '请输入 Hugging Face 令牌'],
    ['Enabling models...', '正在启用模型…'],
    ['Exchanging authorization code for an API key...', '正在验证授权并获取 API Key…'],
  ];
  for (const [source, expected] of cases) {
    assert.ok(source && expected);
    assert.equal(translateProviderMessage('zh-CN', source), expected);
    assert.equal(translateProviderMessage('en', source), source);
  }
  for (const [source, translated] of Object.entries(providerMessages)) {
    assert.equal(translateProviderMessage('zh-CN', source), translated);
    assert.equal(translate('en', translated), source);
  }
});

test('provider translations preserve URLs, codes, identifiers, unknown text and whitespace', () => {
  const url = 'http://localhost:1455/auth/callback?code=fixture-code&state=fixture-state';
  for (const prefix of ['Listening for OAuth callback on ', 'Listening for OpenRouter OAuth callback on ']) {
    const translated = translateProviderMessage('zh-CN', prefix + url);
    assert.ok(translated.endsWith(url));
    assert.match(translated, /正在等待/);
    assert.equal(translateProviderMessage('en', prefix + url), prefix + url);
  }
  for (const value of [url, 'ABCD-1234', 'gpt-fixture-1', 'company.ghe.com', 'Unknown provider prompt', '', 'constructor']) {
    for (const locale of ['zh-CN', 'en'] as const) assert.equal(translateProviderMessage(locale, value), value);
  }
  assert.equal(translateProviderMessage('zh-CN', 'Browser login (default)\u00a0'), '浏览器登录（默认）\u00a0');
  assert.equal(translate('zh-CN', 'Browser login (default)'), 'Browser login (default)');
});

test('the same provider message can switch languages without replacing its source', () => {
  const message = 'Browser login (default)';
  try {
    setLocale('zh-CN'); assert.equal(providerMessage(message), '浏览器登录（默认）');
    setLocale('en'); assert.equal(providerMessage(message), message);
    assert.equal(providerMessage('完整回调地址（自动完成时无需填写）'), 'Full callback URL (leave blank if sign-in completes automatically)');
    setLocale('zh-CN'); assert.equal(providerMessage(message), '浏览器登录（默认）');
  } finally { setLocale(defaultLocale); }
});

test('model connection notices, field labels, and session feedback have English translations', () => {
  for (const path of ['apps/server/models/service.ts', 'apps/server/models/auth-sessions.ts', 'apps/server/models/openai-auth.ts', 'packages/contracts/providers.ts']) {
    const source = ts.createSourceFile(path, readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isStringLiteral(node) && /\p{Script=Han}/u.test(node.text)) {
        assert.ok(Object.hasOwn(english, node.text), `${path}: missing English translation for ${node.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});
