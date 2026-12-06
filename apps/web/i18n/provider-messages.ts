import { getLocale, translate } from './index.ts';
import type { Locale } from './index.ts';
import { providerMessages } from './locales/providers.ts';

const templates: [RegExp, string][] = [
  [/^Select (.+) login method:$/, 'Select {value} login method:'],
  [/^Select (.+) authentication method:$/, 'Select {value} authentication method:'],
  [/^Sign in with (.+)$/, 'Sign in with {value}'],
  [/^Continue with (.+)$/, 'Continue with {value}'],
  [/^Sign in to (.+):$/, 'Sign in to {value}:'],
  [/^Enter (.+) API key$/i, 'Enter {value} API key'],
  [/^Listening for OAuth callback on (.+)$/, 'Listening for OAuth callback on {value}'],
  [/^Listening for OpenRouter OAuth callback on (.+)$/, 'Listening for OpenRouter OAuth callback on {value}'],
];

export function translateProviderMessage(locale: Locale, message: string): string {
  // Translate at render time: an active login keeps its original text and values when language changes.
  if (locale === 'en') return translate(locale, message);
  const key = message.trimEnd();
  const suffix = message.slice(key.length);
  if (Object.hasOwn(providerMessages, key)) return providerMessages[key] + suffix;
  for (const [pattern, template] of templates) {
    const match = pattern.exec(key);
    if (match?.[1]) return translate(locale, providerMessages[template] ?? template, { value: match[1] }) + suffix;
  }
  return translate(locale, message);
}

export function providerMessage(message: string): string {
  return translateProviderMessage(getLocale(), message);
}
