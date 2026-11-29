import { useSyncExternalStore } from 'react';
import { english } from './locales/en.ts';

export type Locale = 'zh-CN' | 'en';
export const localeKey = 'halo.locale';
export const defaultLocale: Locale = 'zh-CN';

export function parseLocale(value: unknown): Locale {
  return value === 'en' ? 'en' : defaultLocale;
}

function readLocale(): Locale {
  try { return parseLocale(localStorage.getItem(localeKey)); }
  catch { return defaultLocale; }
}

let current = readLocale();
const listeners = new Set<() => void>();
export const getLocale = () => current;

export function translate(locale: Locale, message: string, values: Record<string, string | number> = {}): string {
  const key = message.trimEnd();
  const text = locale === 'en' && Object.hasOwn(english, key) ? english[key] + message.slice(key.length) : message;
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}

export function t(message: string, values?: Record<string, string | number>): string {
  return translate(current, message, values);
}

function applyLocale(locale: Locale): void {
  current = locale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
    document.title = t('Halo · 个人工作台');
  }
  for (const listener of listeners) listener();
}

export function setLocale(locale: Locale): boolean {
  let saved = true;
  try { localStorage.setItem(localeKey, locale); }
  catch { saved = false; }
  applyLocale(locale);
  return saved;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const sync = (event: StorageEvent) => {
    if ((event.key === localeKey || event.key === null) && event.storageArea === localStorage) {
      applyLocale(readLocale());
    }
  };
  window.addEventListener('storage', sync);
  return () => { listeners.delete(listener); window.removeEventListener('storage', sync); };
}

// The app root subscribes so switching language preserves component state and drafts.
export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale);
}

applyLocale(current);
