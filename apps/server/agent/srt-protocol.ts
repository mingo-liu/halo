import { z } from 'zod';

const path = z.string();
const integer = z.number().int().nonnegative();
const outputLimits = z.object({ maxBytes: integer, maxLines: integer, minIntervalMs: z.number(), bytesPerSecond: z.number() });
export const shellOptions = z.object({
  cwd: path.optional(), timeout: z.number().optional(),
  spill: z.object({ afterBytes: integer, afterLines: integer }).optional(),
  window: outputLimits.optional(),
});
export const shellOutput = z.object({
  stream: z.enum(['stdout', 'stderr']),
  skipped: z.object({ bytes: integer, newlines: integer, endsWithNewline: z.boolean() }).optional(),
});
export const shellResult = z.object({ exitCode: z.number().int(), spillPath: path.optional() });
export const fileInfo = z.object({
  name: z.string(), path, kind: z.enum(['file', 'directory', 'symlink']), size: z.number(), mtimeMs: z.number(),
});
export const lineScan = z.object({
  newlines: integer, start: integer, end: integer, firstLineEnd: integer, lastLineStart: integer,
  selectedBytes: integer, firstLineBytes: integer,
});
const lineRange = z.object({ startLine: integer, endLine: integer.optional() });
export const request = z.discriminatedUnion('operation', [
  z.object({ operation: z.enum(['absolutePath', 'exists', 'fileInfo', 'readTextFile']), path }),
  z.object({ operation: z.literal('writeFile'), path, text: z.string(), binary: z.boolean() }),
  z.object({ operation: z.literal('openReader'), path, noFollow: z.boolean() }),
  z.object({ operation: z.enum(['readerInfo', 'closeReader']) }),
  z.object({ operation: z.literal('readerRead'), offset: integer, length: integer }),
  z.object({ operation: z.literal('readerScan'), range: lineRange }),
  z.object({ operation: z.literal('exec'), command: z.union([z.string(), z.array(z.string())]), options: shellOptions }),
]);
export type Request = z.infer<typeof request>;
export const fileErrorCode = z.enum([
  'aborted', 'not_found', 'permission_denied', 'not_directory', 'is_directory', 'invalid', 'not_supported', 'unknown',
]);
export const executionErrorCode = z.enum([
  'aborted', 'timeout', 'shell_unavailable', 'spawn_error', 'callback_error', 'unknown',
]);
export const response = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output'), text: z.string(), info: shellOutput }),
  z.object({ type: z.literal('result'), value: z.unknown() }),
  z.object({ type: z.literal('error'), message: z.string(), code: z.string(), spillPath: path.optional() }),
]);
export type Response = z.infer<typeof response>;
