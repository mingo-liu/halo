import { resolve } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  HALO_DATA_DIR: z.string().default('data'),
  HALO_HOST: z.string().default('127.0.0.1'),
  HALO_PORT: z.coerce.number().int().min(1).max(65535).default(8788),
  HALO_ORIGIN: z.url({ protocol: /^https?$/ }).transform((url) => new URL(url).origin).optional(),
  HALO_OWNER_PASSWORD: z.string().min(12),
  HALO_DEMO: z.enum(['0', '1']).default('0'),
  HALO_MODEL: z.string().min(1).default('gpt-6-sol'),
  OPENAI_API_KEY: z.string().transform((value) => value.trim() || undefined).optional(),
  TAVILY_API_KEY: z.string().transform((value) => value.trim() || undefined).optional(),
  HALO_MAX_ACTIVE_RUNS: z.coerce.number().int().min(1).max(8).default(2),
});
export type Config = ReturnType<typeof readConfig>;

export function readConfig(env: NodeJS.ProcessEnv) {
  const value = schema.parse(env);
  if (value.HALO_DEMO !== '1' && (!value.OPENAI_API_KEY || !value.TAVILY_API_KEY)) {
    throw new Error('OPENAI_API_KEY and TAVILY_API_KEY are required outside demo mode.');
  }
  return {
    dataDir: resolve(value.HALO_DATA_DIR),
    host: value.HALO_HOST,
    port: value.HALO_PORT,
    origin: value.HALO_ORIGIN,
    password: value.HALO_OWNER_PASSWORD,
    demo: value.HALO_DEMO === '1',
    model: value.HALO_MODEL,
    searchKey: value.TAVILY_API_KEY,
    concurrency: value.HALO_MAX_ACTIVE_RUNS,
  };
}
