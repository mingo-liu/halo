import { useSyncExternalStore } from 'react';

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
let english: Readonly<Record<string, string>> = {};
let serverTemplates: { prefix: string; suffix: string; translation: string; fieldLabel: boolean }[] = [];
let loaded = false;
async function loadEnglish() {
  english = (await import('./locales/en.ts')).english;
  // HTTP errors arrive with the filename, field label or limit already interpolated.
  serverTemplates = Object.entries(english).flatMap(([key, translation]) => {
    const [prefix, suffix] = key.split('{detail}');
    return prefix !== undefined && suffix !== undefined ? [{ prefix, suffix, translation, fieldLabel: key === '请填写 {detail}。' }] : [];
  });
  loaded = true;
}
if (current === 'en' || typeof window === 'undefined') await loadEnglish();
let requested = current;
const listeners = new Set<() => void>();
export const getLocale = () => current;

export function translate(locale: Locale, message: string, values: Record<string, string | number> = {}): string {
  const key = message.trimEnd();
  if (locale === 'en' && !Object.hasOwn(english, key)) {
    for (const { prefix, suffix, translation, fieldLabel } of serverTemplates) {
      if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      const detail = key.slice(prefix.length, key.length - suffix.length);
      const value = fieldLabel && Object.hasOwn(english, detail) ? english[detail] : detail;
      return translation.replace('{detail}', () => value ?? detail) + message.slice(key.length);
    }
  }
  const text = locale === 'en' && Object.hasOwn(english, key) ? english[key] + message.slice(key.length) : message;
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}

export function t(message: string, values?: Record<string, string | number>): string {
  return translate(current, message, values);
}

function applyLocale(locale: Locale): void {
  requested = locale;
  if (locale === 'en' && !loaded) {
    void loadEnglish().then(() => { if (requested === locale) applyLocale(locale); })
      .catch(() => { if (requested === locale) applyLocale(defaultLocale); });
    return;
  }
  current = locale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
    document.title = 'Halo';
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
  if (listeners.size === 1) window.addEventListener('storage', sync);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener('storage', sync);
  };
}

function sync(event: StorageEvent) {
  if ((event.key === localeKey || event.key === null) && event.storageArea === localStorage) {
    applyLocale(readLocale());
  }
}

// The app root subscribes so switching language preserves component state and drafts.
export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale);
}

applyLocale(current);
