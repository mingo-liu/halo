import { z } from 'zod';
import { preferences, title } from './index.ts';

export const MAX_MEMORY_IMPORT_BYTES = 8 * 1024 * 1024;
export const memoryArchive = z.object({
  version: z.literal(1),
  notes: z.array(z.object({ title, markdown: z.string().min(1).max(60_000) }).strict()).max(2000),
  preferences: preferences.optional(),
}).strict();
export const memoryImport = z.object({ key: z.uuid(), memory: memoryArchive.extend({ preferences }) }).strict();
export const memoryImportResult = z.object({ preferences: z.boolean() });
export const dataSummary = z.object({
  threads: z.number().int().nonnegative(), runs: z.number().int().nonnegative(),
  attachments: z.number().int().nonnegative(), schedules: z.number().int().nonnegative(),
  watches: z.number().int().nonnegative().default(0), activeRuns: z.number().int().nonnegative(),
});
