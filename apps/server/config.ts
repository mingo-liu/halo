import { resolve } from 'node:path';
import { z } from 'zod';
import { githubCallbackPath, githubOAuthConfig } from './connectors/github/github-oauth.ts';
import { googleCallbackPath, googleOAuthConfig } from './connectors/google/google-oauth.ts';

const schema = z.object({
  HALO_DATA_DIR: z.string().default('data'),
  HALO_HOST: z.string().default('127.0.0.1'),
  HALO_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  HALO_ORIGIN: z.url({ protocol: /^https?$/ }).transform((url) => new URL(url).origin).optional(),
  HALO_DEMO: z.enum(['0', '1']).default('0'),
  HALO_MODEL: z.string().min(1).default('gpt-6-sol'),
  HALO_MODEL_API: z.enum(['responses', 'chat-completions']).default('responses'),
  HALO_MODEL_MAX_TOKENS: z.coerce.number().int().min(256).max(262_144).optional(),
  OPENAI_API_KEY: z.string().transform((value) => value.trim() || undefined).optional(),
  OPENAI_BASE_URL: z.string().transform((value) => value.trim() || undefined).optional(),
  HALO_MAX_ACTIVE_RUNS: z.coerce.number().int().min(1).max(8).default(2),
  GOOGLE_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  GOOGLE_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
  GITHUB_CLIENT_ID: z.string().trim().transform((value) => value || undefined).optional(),
  GITHUB_CLIENT_SECRET: z.string().trim().transform((value) => value || undefined).optional(),
});
const modelBaseUrl = z.url().transform((value) => new URL(value)).refine((url) => {
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback));
}, 'OPENAI_BASE_URL must use HTTPS or loopback HTTP, with no credentials, query string or fragment.');
export type Config = ReturnType<typeof readConfig>;

export function readConfig(env: NodeJS.ProcessEnv) {
  const value = schema.parse(env);
  const github = value.GITHUB_CLIENT_ID || value.GITHUB_CLIENT_SECRET ? githubOAuthConfig.parse({
    clientId: value.GITHUB_CLIENT_ID, clientSecret: value.GITHUB_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${githubCallbackPath}`,
  }) : undefined;
  const google = value.GOOGLE_CLIENT_ID || value.GOOGLE_CLIENT_SECRET ? googleOAuthConfig.parse({
    clientId: value.GOOGLE_CLIENT_ID, clientSecret: value.GOOGLE_CLIENT_SECRET,
    callbackUrl: `${value.HALO_ORIGIN ?? `http://${value.HALO_HOST}:${value.HALO_PORT}`}${googleCallbackPath}`,
  }) : undefined;
  const common = {
    ...(google ? { google } : {}),
    ...(github ? { github } : {}),
    dataDir: resolve(value.HALO_DATA_DIR),
    host: value.HALO_HOST,
    port: value.HALO_PORT,
    origin: value.HALO_ORIGIN,
    model: value.HALO_MODEL,
    concurrency: value.HALO_MAX_ACTIVE_RUNS,
  };
  if (value.HALO_DEMO === '1') return { ...common, demo: true } satisfies { demo: true } & typeof common;
  if (!value.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required outside demo mode.');
  const baseUrl = modelBaseUrl.parse(value.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').href.replace(/\/+$/, '');
  return {
    ...common, demo: false, openai: { apiKey: value.OPENAI_API_KEY, baseUrl, api: value.HALO_MODEL_API, maxTokens: value.HALO_MODEL_MAX_TOKENS },
  } satisfies { demo: false; openai: { apiKey: string; baseUrl: string; api: 'responses' | 'chat-completions'; maxTokens?: number } } & typeof common;
}
