import { z } from 'zod';
import { preferences, title } from './index.ts';

export const MAX_MEMORY_IMPORT_BYTES = 8 * 1024 * 1024;
export const memoryArchive = z.object({
  version: z.literal(1),
  notes: z.array(z.object({ title, markdown: z.string().min(1).max(60_000) }).strict()).max(2000),
  preferences: preferences.optional(),
}).strict().refine((value) => value.notes.length > 0 || value.preferences !== undefined, '文件中没有可导入的笔记或偏好。');
export const memoryImport = z.object({ key: z.uuid(), memory: memoryArchive }).strict();
export const memoryImportResult = z.object({ notes: z.number().int().nonnegative(), preferences: z.boolean() });
export const dataSummary = z.object({
  threads: z.number().int().nonnegative(), runs: z.number().int().nonnegative(), notes: z.number().int().nonnegative(),
  attachments: z.number().int().nonnegative(), schedules: z.number().int().nonnegative(), activeRuns: z.number().int().nonnegative(),
});
