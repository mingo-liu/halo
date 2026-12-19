import { z } from 'zod';

export const workspaceFileName = z.enum(['SOUL.md', 'MEMORY.md']);
export type WorkspaceFileName = z.infer<typeof workspaceFileName>;
export const workspaceFileLimits: Record<WorkspaceFileName, number> = { 'SOUL.md': 8 * 1024, 'MEMORY.md': 32 * 1024 };
export const MEMORY_FILE_LIMIT = 32 * 1024;
export const MEMORY_HOT_SOFT_TARGET = 8 * 1024;
export const topicSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, '主题名称仅支持小写字母、数字和连字符。');
export type TopicSlug = z.infer<typeof topicSlug>;
export const memoryFilePath = z.string().regex(/^(?:MEMORY\.md|memories\/[a-z0-9][a-z0-9-]{0,63}\.md)$/, '无效的记忆文件路径。');
export type MemoryFilePath = z.infer<typeof memoryFilePath>;
const encoder = new TextEncoder();
const workspaceSizeError = { message: '文件超过容量上限，请缩短内容后保存。', params: { workspaceTooLarge: true } };
const content = z.string().refine((value) => value.isWellFormed(), '文件包含无效的 Unicode 字符。')
  .refine((value) => encoder.encode(value).length <= MEMORY_FILE_LIMIT, workspaceSizeError);
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const workspaceFile = z.object({ name: workspaceFileName, content, version })
  .refine((file) => encoder.encode(file.content).length <= workspaceFileLimits[file.name], workspaceSizeError);
export type WorkspaceFile = z.infer<typeof workspaceFile>;
export const workspaceFileUpdate = z.object({ content, version }).strict();

export const memoryOrigin = z.enum(['manual', 'explicit_tool', 'auto_distill']);
export type MemoryOrigin = z.infer<typeof memoryOrigin>;
export const memoryCategory = z.enum(['core', 'preference', 'rule', 'detail']);
export type MemoryCategory = z.infer<typeof memoryCategory>;

export const topicSummary = z.object({
  topic: topicSlug,
  filePath: memoryFilePath,
  entryCount: z.number().int().nonnegative(),
  summary: z.string().max(120),
  bytes: z.number().int().nonnegative(),
});
export type TopicSummary = z.infer<typeof topicSummary>;

export const memoryTopicFile = z.object({
  topic: topicSlug,
  filePath: memoryFilePath,
  content,
  version,
  bytes: z.number().int().nonnegative(),
});
export type MemoryTopicFile = z.infer<typeof memoryTopicFile>;

export const memorySearchResult = z.object({
  entryId: z.string(),
  topic: z.string(),
  filePath: memoryFilePath,
  version,
  text: z.string(),
  updatedAt: z.number(),
});
export type MemorySearchResult = z.infer<typeof memorySearchResult>;

export const memoryRevisionAction = z.enum(['remember', 'update_memory', 'forget_memory', 'replace_file', 'consolidate', 'revert']);
export const memoryRevisionSource = z.enum(['tool', 'auto_distill', 'consolidation', 'ui', 'revert']);

export const memoryRevision = z.object({
  id: z.string(),
  batchId: z.string(),
  filePath: memoryFilePath,
  entryId: z.string().nullable(),
  action: memoryRevisionAction,
  source: memoryRevisionSource,
  runId: z.string().nullable(),
  threadId: z.string().nullable(),
  summary: z.string(),
  beforeHash: version,
  afterHash: version,
  createdAt: z.number(),
  revertedAt: z.number().nullable(),
});
export type MemoryRevision = z.infer<typeof memoryRevision>;

export const memorySettings = z.object({
  autoDistillEnabled: z.boolean(),
  generation: z.number().int().positive(),
});
export type MemorySettings = z.infer<typeof memorySettings>;
export const memorySettingsUpdate = z.object({ autoDistillEnabled: z.boolean() }).strict();

export const memoryDistillJobState = z.enum(['extracting', 'planned', 'completed', 'cancelled', 'parked']);
export const memoryDistillJobSummary = z.object({
  id: z.string(),
  threadId: z.string(),
  generation: z.number().int().positive(),
  fromSeq: z.number().int().nonnegative(),
  targetSeq: z.number().int().positive(),
  state: memoryDistillJobState,
  attempts: z.number().int().nonnegative(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type MemoryDistillJobSummary = z.infer<typeof memoryDistillJobSummary>;

export const uncertainBatchFile = z.object({
  filePath: memoryFilePath,
  beforeExists: z.boolean(),
  afterExists: z.boolean(),
  beforeHash: version,
  afterHash: version,
  currentExists: z.boolean(),
  currentHash: version.nullable(),
  beforeContent: z.string(),
  afterContent: z.string(),
});

export const uncertainBatchSummary = z.object({
  id: z.string(),
  source: memoryRevisionSource,
  createdAt: z.number(),
  files: z.array(uncertainBatchFile),
});
export type UncertainBatchSummary = z.infer<typeof uncertainBatchSummary>;

export const uncertainBatchResolution = z.object({
  decision: z.enum(['accept_current', 'restore_before']),
  expectedFiles: z.array(uncertainBatchFile.pick({ filePath: true, currentExists: true, currentHash: true })).min(1),
}).strict();

export const consolidationResult = z.object({
  ran: z.boolean(),
  batchId: z.string().nullable(),
  movedCount: z.number().int().nonnegative(),
  mergedCount: z.number().int().nonnegative(),
  skippedFullDestination: z.boolean(),
  manualReviewSuggested: z.boolean(),
  promotionSuggestions: z.array(z.object({
    entryId: z.string(),
    filePath: memoryFilePath,
    text: z.string(),
    accessCount: z.number().int().nonnegative(),
  })),
});
export type ConsolidationResult = z.infer<typeof consolidationResult>;
