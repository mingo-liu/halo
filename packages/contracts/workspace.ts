import { z } from 'zod';

export const workspaceFileName = z.enum(['SOUL.md', 'MEMORY.md']);
export type WorkspaceFileName = z.infer<typeof workspaceFileName>;
export const workspaceFileLimits: Record<WorkspaceFileName, number> = { 'SOUL.md': 8 * 1024, 'MEMORY.md': 32 * 1024 };
const content = z.string().max(32 * 1024).refine((value) => value.isWellFormed(), '文件包含无效的 Unicode 字符。');
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const workspaceFile = z.object({ name: workspaceFileName, content, version });
export type WorkspaceFile = z.infer<typeof workspaceFile>;
export const workspaceFileUpdate = z.object({ content, version }).strict();
