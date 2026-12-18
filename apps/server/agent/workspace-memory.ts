import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Store, StoredRun } from '../storage/store.ts';
import { memoryEvidenceRow, normalizedMemoryHash, normalizeMemoryText } from '../storage/memory-store.ts';
import type { MemoryEntryMeta, StoredMemoryRevision } from '../storage/memory-store.ts';
import { HttpError, required } from '../errors.ts';
import { isTerminal } from '../../../packages/contracts/index.ts';
import {
  MEMORY_FILE_LIMIT,
  MEMORY_HOT_SOFT_TARGET,
  memoryFilePath,
  topicSlug,
  topicSummary,
  workspaceFileLimits,
} from '../../../packages/contracts/workspace.ts';
import type {
  MemoryCategory,
  MemoryFilePath,
  MemoryOrigin,
  MemorySearchResult,
  TopicSlug,
  TopicSummary,
  UncertainBatchSummary,
  WorkspaceFileName,
} from '../../../packages/contracts/workspace.ts';

export const SOUL_TEMPLATE = `# SOUL

This file defines Halo's personality, values, judgment, and communication style.
Halo reads it at the start of each new task and follows it within the bounds of its built-in rules and the user's current instructions.
The user can edit this file directly or explicitly ask Halo to update it.

Be clear, candid, and concise. Explain uncertainty and give reasons for disagreement.
`;

export const MEMORY_TEMPLATE = `# MEMORY

This file stores durable core facts, strong preferences, and standing decisions that remain useful across conversations.
Halo saves, updates, or removes memories at the user's request, and can also extract clear preferences in the background when enabled in Settings.
Detailed project or domain notes can live in topic files under memories/*.md and are retrieved on demand.
The user can review, edit, or undo changes at any time. Keep entries concise and specific, and avoid temporary progress, assumptions, and credentials.

## Memories
`;

export function topicTemplate(topic: TopicSlug): string {
  return `# ${topic}\n\n## Memories\n`;
}

export const MEMORY_TOOL_NAMES = ['remember', 'update_memory', 'forget_memory', 'search_memory', 'read_memory'] as const;
const MAX_TOPIC_SUMMARIES = 20;
const MAX_SUMMARY_CHARS = 120;
const MAX_SEARCH_CHARS = 6_000;

export const contextSnapshot = z.object({
  soul: z.string(),
  memory: z.string(),
  version: z.string(),
  warnings: z.string().array(),
  topics: topicSummary.array().default([]),
});

export const memoryWrite = z.object({
  taskId: z.number(),
  runId: z.string(),
  filePath: memoryFilePath.default('MEMORY.md'),
  batchId: z.string().optional(),
  beforeHash: z.string(),
  afterHash: z.string(),
  result: z.string(),
  entryId: z.string(),
  contentHash: z.string(),
  action: z.enum(['remember', 'update_memory', 'forget_memory']),
  state: z.enum(['pending', 'completed', 'uncertain']),
});

export const memoryChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('remember'), text: z.string().trim().min(1).max(2000), topic: topicSlug.optional() }),
  z.object({ action: z.literal('update_memory'), id: z.string().min(1), text: z.string().trim().min(1).max(2000), topic: topicSlug.optional() }),
  z.object({ action: z.literal('forget_memory'), id: z.string().min(1), topic: topicSlug.optional() }),
]);

const entryMetaSnapshot = z.object({
  entryId: z.string(),
  filePath: memoryFilePath,
  origin: z.enum(['manual', 'explicit_tool', 'auto_distill']),
  normalizedHash: z.string().nullable(),
  rawHash: z.string(),
  pinned: z.boolean(),
  category: z.enum(['core', 'preference', 'rule', 'detail']),
  explicitCorrection: z.boolean(),
  sourceThreadId: z.string().nullable(),
  sourceRunId: z.string().nullable(),
  sourceInputId: z.number().int().nullable(),
  forgotten: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
type EntryMetaSnapshot = z.infer<typeof entryMetaSnapshot>;

const batchPlanSchema = z.object({
  kind: z.enum(['entry_change', 'replace_file', 'revert', 'consolidate']),
  taskId: z.number().optional(),
  runId: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
  summary: z.string(),
  evidence: memoryEvidenceRow.array().optional(),
  clearEvidence: z.string().array().optional(),
  revertedRevisionId: z.string().optional(),
  revertedBatchId: z.string().optional(),
  revisions: z.array(z.object({
    id: z.string(),
    filePath: memoryFilePath,
    entryId: z.string().nullable(),
    action: z.enum(['remember', 'update_memory', 'forget_memory', 'replace_file', 'consolidate', 'revert']),
    beforeEntryText: z.string().nullable(),
    afterEntryText: z.string().nullable(),
    beforeMetadata: z.array(entryMetaSnapshot),
    afterMetadata: z.array(entryMetaSnapshot),
  })).default([]),
});

export function isPrivateConversationRun(store: Store, run: Pick<StoredRun, 'id' | 'trigger' | 'scheduleId'>): boolean {
  return !store.subagentForRun(run.id) && run.trigger === 'manual' && run.scheduleId === null;
}

export function workspaceDirectory(configured?: string): string {
  const value = configured?.trim() || process.env.HALO_WORKSPACE_DIR?.trim();
  return value ? resolve(value) : join(homedir(), '.halo', 'workspace');
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function topicFilePath(topic?: TopicSlug): MemoryFilePath {
  return topic ? `memories/${topicSlug.parse(topic)}.md` : 'MEMORY.md';
}

export function topicFromPath(filePath: MemoryFilePath): string {
  if (filePath === 'MEMORY.md') return 'MEMORY.md';
  return basename(filePath, '.md');
}

export function initializeWorkspace(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const templates = { 'SOUL.md': SOUL_TEMPLATE, 'MEMORY.md': MEMORY_TEMPLATE };
  for (const [name, text] of Object.entries(templates)) {
    try { writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function assertMemoriesDirectory(directory: string, create = false): string {
  const dir = join(directory, 'memories');
  if (!existsSync(dir)) {
    if (!create) return dir;
    mkdirSync(dir, { recursive: false, mode: 0o700 });
  }
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new HttpError(400, 'memories: expected a regular directory.');
  }
  return dir;
}

function resolveEditablePath(directory: string, filePath: WorkspaceFileName | MemoryFilePath, createParent = false): {
  fullPath: string;
  limit: number;
} {
  if (filePath === 'SOUL.md' || filePath === 'MEMORY.md') {
    return { fullPath: join(directory, filePath), limit: workspaceFileLimits[filePath] };
  }
  const parsed = memoryFilePath.parse(filePath);
  const slug = basename(parsed, '.md');
  topicSlug.parse(slug);
  const dir = assertMemoriesDirectory(directory, createParent);
  const fullPath = join(dir, `${slug}.md`);
  if (dirname(fullPath) !== dir) throw new HttpError(400, '无效的记忆文件路径。');
  return { fullPath, limit: MEMORY_FILE_LIMIT };
}

function readBoundedFile(fullPath: string, label: string, limit: number): { exists: boolean; content: string; hash: string } {
  let fd: number;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { exists: false, content: '', hash: contentHash('') };
    throw new Error(`${label}: unable to open a regular file.`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label}: expected a regular file.`);
    if (stat.nlink > 1) throw new Error(`${label}: hard-linked files are not allowed.`);
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error(`${label}: exceeds ${limit / 1024} KiB; shorten the file.`);
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      return { exists: true, content, hash: contentHash(content) };
    } catch {
      throw new Error(`${label}: invalid UTF-8.`);
    }
  } finally {
    closeSync(fd);
  }
}

export function readWorkspaceFile(directory: string, name: WorkspaceFileName | MemoryFilePath): string {
  const { fullPath, limit } = resolveEditablePath(directory, name, false);
  return readBoundedFile(fullPath, name, limit).content;
}

export function readMemoryFileState(directory: string, filePath: MemoryFilePath): { exists: boolean; content: string; hash: string } {
  const { fullPath, limit } = resolveEditablePath(directory, filePath, false);
  return readBoundedFile(fullPath, filePath, limit);
}

function writeFileAtomically(directory: string, name: WorkspaceFileName | MemoryFilePath, content: string, version: string | null, afterExists = true): void {
  const { fullPath, limit } = resolveEditablePath(directory, name, afterExists);
  if (afterExists && Buffer.byteLength(content) > limit) {
    throw new HttpError(413, '文件超过容量上限，请缩短内容后保存。');
  }
  if (version !== null) {
    const current = readBoundedFile(fullPath, name, limit);
    if (afterExists && current.exists && current.content === content) return;
    if (!afterExists && !current.exists) return;
    if (current.hash !== version) {
      throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
    }
  } else {
    // Expect the file to still be unreadable/corrupt when restoring over an unhashed state.
    let readable = false;
    try {
      readBoundedFile(fullPath, name, limit);
      readable = true;
    } catch { /* Still unreadable as expected. */ }
    if (readable) {
      throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
    }
  }
  const parent = dirname(fullPath);
  if (!afterExists) {
    if (existsSync(fullPath)) unlinkSync(fullPath);
    const dirFd = openSync(parent, 'r');
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    return;
  }
  const temporary = join(parent, `.${basename(fullPath)}-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    // Synchronous replacement serializes browser saves with agent writes in this process.
    if (version !== null && readBoundedFile(fullPath, name, limit).hash !== version) {
      throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
    }
    renameSync(temporary, fullPath);
    const directoryFd = openSync(parent, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function replaceWorkspaceFile(directory: string, name: WorkspaceFileName | MemoryFilePath, content: string, version: string): void {
  writeFileAtomically(directory, name, content, version, true);
}

export function discoverTopicFiles(directory: string, warnings: string[] = []): { topic: TopicSlug; filePath: MemoryFilePath }[] {
  const dir = join(directory, 'memories');
  if (!existsSync(dir)) return [];
  let info;
  try { info = lstatSync(dir); } catch { return []; }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    warnings.push('memories: expected a regular directory.');
    return [];
  }
  const found: { topic: TopicSlug; filePath: MemoryFilePath }[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || !name.endsWith('.md')) continue;
    const slug = name.slice(0, -3);
    const parsed = topicSlug.safeParse(slug);
    if (!parsed.success) continue;
    const candidate = join(dir, name);
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
        warnings.push(`memories/${name}: skipped non-regular or linked file.`);
        continue;
      }
      found.push({ topic: parsed.data, filePath: `memories/${parsed.data}.md` });
    } catch {
      warnings.push(`memories/${name}: unable to inspect file.`);
    }
  }
  return found;
}

function summarizeEntries(entries: readonly { text: string }[]): string {
  const joined = entries.slice(0, 3).map((entry) => normalizeMemoryText(entry.text)).join(' · ');
  if (joined.length <= MAX_SUMMARY_CHARS) return joined;
  return `${joined.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export function listTopicSummaries(directory: string, warnings: string[] = [], excludedPaths: ReadonlySet<string> = new Set()): TopicSummary[] {
  const summaries: TopicSummary[] = [];
  for (const { topic, filePath } of discoverTopicFiles(directory, warnings)) {
    if (excludedPaths.has(filePath)) continue;
    try {
      const state = readMemoryFileState(directory, filePath);
      if (!state.exists) continue;
      const entries = memoryEntries(state.content, filePath, state.hash);
      summaries.push({
        topic,
        filePath,
        entryCount: entries.length,
        summary: summarizeEntries(entries),
        bytes: Buffer.byteLength(state.content),
      });
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : `${filePath}: unable to read.`);
    }
  }
  return summaries.slice(0, MAX_TOPIC_SUMMARIES);
}

export function loadWorkspaceContext(directory: string, includeMemory: boolean, service?: MemoryMutationService): z.infer<typeof contextSnapshot> {
  const warnings: string[] = [];
  function read(name: 'SOUL.md' | 'MEMORY.md') {
    try { return readWorkspaceFile(directory, name); }
    catch (error) { warnings.push(error instanceof Error ? error.message : `${name}: unable to read.`); return ''; }
  }
  const soul = read('SOUL.md');
  const scan = includeMemory ? service?.syncIndex() : undefined;
  if (scan) warnings.push(...scan.warnings);
  const memory = includeMemory && !scan?.quarantined.has('MEMORY.md') ? read('MEMORY.md') : '';
  const topics = includeMemory ? listTopicSummaries(directory, warnings, scan?.quarantined) : [];
  return { soul, memory, version: contentHash(memory), warnings, topics };
}

// Unmanaged paragraphs remain editable without requiring users to add metadata.
// Offset-based manual IDs are scoped by filePath + version when provided.
export function memoryEntries(markdown: string, filePath?: string, version?: string) {
  const heading = /^## Memories\r?$/m.exec(markdown);
  const bodyStart = heading ? heading.index + heading[0].length + 1 : 0;
  const entries: { id: string; text: string; start: number; end: number; managed: boolean }[] = [];
  const pattern = /<!-- halo-memory:([\w-]+) updated:[^\n]* -->\r?\n([\s\S]*?)\r?\n<!-- \/halo-memory -->|([^\n]+(?:\n(?!\r?\n|<!-- halo-memory:)[^\n]+)*)/g;
  const scopePrefix = filePath && version ? `${contentHash(`${filePath}:${version}`).slice(0, 8)}-` : '';
  for (const match of markdown.slice(bodyStart).matchAll(pattern)) {
    const text = (match[2] ?? match[3] ?? '').trim();
    if (!text) continue;
    const managed = match[1] !== undefined;
    entries.push({
      id: match[1] ?? `manual-${scopePrefix}${bodyStart + match.index}-${contentHash(text).slice(0, 12)}`,
      text,
      start: bodyStart + match.index,
      end: bodyStart + match.index + match[0].length,
      managed,
    });
  }
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('MEMORY.md: duplicate entry IDs; repair the file before editing.');
  }
  const managedCount = entries.filter((entry) => entry.managed).length;
  if ([...markdown.slice(bodyStart).matchAll(/<!-- halo-memory:/g)].length !== managedCount
    || [...markdown.slice(bodyStart).matchAll(/<!-- \/halo-memory -->/g)].length !== managedCount) {
    throw new Error('MEMORY.md: invalid entry markers; repair the file before editing.');
  }
  return entries;
}

function block(id: string, text: string): string {
  if (text.includes('<!--') || text.includes('## Memories')) {
    throw new HttpError(400, 'Memory text contains reserved Markdown markers.');
  }
  return `<!-- halo-memory:${id} updated:${new Date().toISOString()} -->\n${text}\n<!-- /halo-memory -->`;
}

export function renderManagedBlock(id: string, text: string): string {
  return block(id, text);
}

/**
 * Authority ranking used by consolidation:
 * 5: Explicit user correction
 * 4: Manual file edit or explicit confirmed tool write
 * 3: Repeated stable expression across multiple independent runs (>= 2)
 * 2: Single background auto_distill entry
 */
export function authorityRank(meta: Pick<MemoryEntryMeta, 'origin' | 'explicitCorrection'>, distinctEvidenceRuns: number): number {
  if (meta.explicitCorrection) return 5;
  if (meta.origin === 'manual' || meta.origin === 'explicit_tool') return 4;
  if (distinctEvidenceRuns >= 2) return 3;
  return 2;
}

function toMetaSnapshot(meta: MemoryEntryMeta): EntryMetaSnapshot {
  return {
    entryId: meta.entryId,
    filePath: meta.filePath,
    origin: meta.origin,
    normalizedHash: meta.normalizedHash,
    rawHash: meta.rawHash,
    pinned: meta.pinned,
    category: meta.category,
    explicitCorrection: meta.explicitCorrection,
    sourceThreadId: meta.sourceThreadId,
    sourceRunId: meta.sourceRunId,
    sourceInputId: meta.sourceInputId,
    forgotten: meta.forgotten,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

function parseMetaSnapshots(raw: string): EntryMetaSnapshot[] {
  return z.array(entryMetaSnapshot).parse(JSON.parse(raw));
}

function summarizeMutation(action: string, text?: string): string {
  const preview = text ? normalizeMemoryText(text).slice(0, 80) : '';
  switch (action) {
    case 'remember': return preview ? `新增记忆：${preview}` : '新增记忆';
    case 'update_memory': return preview ? `更新记忆：${preview}` : '更新记忆';
    case 'forget_memory': return preview ? `移除记忆：${preview}` : '移除记忆';
    case 'replace_file': return preview || '更新记忆文件';
    case 'revert': return preview || '撤销记忆变更';
    default: return preview || '整理记忆';
  }
}

export class MemoryMutationService {
  readonly directory: string;
  readonly store: Store;

  constructor(directory: string, store: Store) {
    this.directory = directory;
    this.store = store;
  }

  recover(): void {
    for (const pending of this.store.pendingMemoryWrites()) this.#recoverLegacyWrite(pending);
    for (const batch of this.store.memory.pendingBatches()) this.#recoverBatch(batch.id);
  }

  #recoverLegacyWrite(pending: z.infer<typeof memoryWrite>): string | undefined {
    try {
      const state = readMemoryFileState(this.directory, pending.filePath);
      if (state.hash === pending.afterHash) {
        return this.store.completeMemoryWrite(pending.taskId);
      }
    } catch { /* Unreadable files cannot prove the outcome of a previous write. */ }
    this.store.markMemoryUncertain(pending.taskId);
    return undefined;
  }

  #recoverBatch(batchId: string): boolean {
    const batch = this.store.memory.getBatch(batchId);
    if (!batch || batch.state !== 'pending') return batch?.state === 'completed';
    const files = this.store.memory.getBatchFiles(batchId);
    const plan = batchPlanSchema.parse(JSON.parse(batch.plan));
    let allAfter = files.length > 0;
    for (const file of files) {
      try {
        const state = readMemoryFileState(this.directory, memoryFilePath.parse(file.filePath));
        if (state.exists !== file.afterExists || state.hash !== file.afterHash) {
          allAfter = false;
          break;
        }
      } catch {
        allAfter = false;
        break;
      }
    }
    if (allAfter) {
      this.#finalizeBatch(batchId, plan, batch.source);
      return true;
    }
    this.store.memory.setBatchState(batchId, 'uncertain');
    if (plan.taskId !== undefined && this.store.getMemoryWrite(plan.taskId)) {
      this.store.markMemoryUncertain(plan.taskId);
    }
    return false;
  }

  #abortBatchOnError(batchId: string, error: unknown, writtenCount: number, taskId?: number): void {
    if (writtenCount === 0 && error instanceof HttpError && (error.statusCode === 409 || error.statusCode === 413)) {
      this.store.memory.transaction(() => {
        this.store.memory.setBatchState(batchId, 'failed', Date.now());
        if (taskId !== undefined) this.store.deleteMemoryWrite(taskId);
      });
      return;
    }
    this.#recoverBatch(batchId);
  }

  #finalizeBatch(batchId: string, plan: z.infer<typeof batchPlanSchema>, source: z.infer<typeof batchPlanSchema>['kind'] extends never ? never : 'tool' | 'auto_distill' | 'consolidation' | 'ui' | 'revert'): void {
    const files = this.store.memory.getBatchFiles(batchId);
    const now = Date.now();
    this.store.memory.transaction(() => {
      const current = this.store.memory.getBatch(batchId);
      if (!current || current.state === 'completed') return;
      this.store.memory.setBatchState(batchId, 'completed', now);
      // Moving an ID removes it from one file but keeps it in the batch.
      const retained = new Set(plan.revisions.flatMap((rev) => rev.afterMetadata.map((meta) => meta.entryId)));
      for (const rev of plan.revisions) {
        const beforeIds = new Set(rev.beforeMetadata.map((item) => item.entryId));
        for (const removedId of beforeIds) {
          if (!retained.has(removedId)) this.store.memory.deleteEntryMeta(removedId);
        }
        for (const meta of rev.afterMetadata) {
          const existing = this.store.memory.getEntryMeta(meta.entryId);
          this.store.memory.upsertEntryMeta({
            ...meta,
            accessCount: existing?.accessCount ?? 0,
            lastAccessedAt: existing?.lastAccessedAt ?? null,
          });
        }
        const fileRow = files.find((item) => item.filePath === rev.filePath);
        if (fileRow) {
          this.store.memory.insertRevision({
            id: rev.id,
            batchId,
            filePath: rev.filePath,
            entryId: rev.entryId,
            action: rev.action,
            source,
            runId: plan.runId ?? null,
            threadId: plan.threadId ?? null,
            summary: plan.summary,
            beforeExists: fileRow.beforeExists,
            afterExists: fileRow.afterExists,
            beforeHash: fileRow.beforeHash,
            afterHash: fileRow.afterHash,
            beforeMetadata: JSON.stringify(rev.beforeMetadata),
            afterMetadata: JSON.stringify(rev.afterMetadata),
            beforeEntryText: rev.beforeEntryText,
            afterEntryText: rev.afterEntryText,
            beforeContent: fileRow.beforeContent,
            afterContent: fileRow.afterContent,
            createdAt: now,
          });
        }
      }
      for (const id of plan.clearEvidence ?? []) this.store.memory.clearEvidenceForEntry(id);
      for (const evidence of plan.evidence ?? []) this.store.memory.addEvidence(evidence);
      if (plan.revertedRevisionId) this.store.memory.markRevisionReverted(plan.revertedRevisionId, now);
      if (plan.revertedBatchId) this.store.memory.markBatchReverted(plan.revertedBatchId, now);
      for (const rev of plan.revisions) {
        if (rev.action === 'forget_memory' && rev.entryId && rev.beforeEntryText) {
          this.store.memory.suppressEntryEvidence(rev.entryId, normalizedMemoryHash(rev.beforeEntryText), 'forgotten', now);
        }
        if (rev.action === 'revert' && plan.revertedRevisionId) {
          const original = this.store.memory.getRevision(plan.revertedRevisionId);
          if (original && original.source === 'auto_distill' && original.action === 'remember' && original.entryId && original.afterEntryText) {
            this.store.memory.suppressEntryEvidence(original.entryId, normalizedMemoryHash(original.afterEntryText), 'reverted', now);
          }
        }
      }
      if (plan.taskId !== undefined && this.store.getMemoryWrite(plan.taskId)) {
        const rev = plan.revisions[0];
        this.store.completeMemoryWrite(plan.taskId, rev?.afterEntryText ?? rev?.beforeEntryText ?? undefined);
      }
    });
    for (const file of files) {
      const path = memoryFilePath.parse(file.filePath);
      if (!file.afterExists) {
        this.store.memory.removeFileIndex(path);
      } else {
        try {
          const parsed = memoryEntries(file.afterContent, path, file.afterHash);
          this.store.memory.replaceFileIndex(path, file.afterHash, topicFromPath(path), parsed, now);
        } catch {
          this.store.memory.removeFileIndex(path);
        }
      }
    }
    this.store.memory.pruneRetention(now);
  }

  syncIndex(): { warnings: string[]; quarantined: Set<MemoryFilePath> } {
    this.recover();
    const warnings: string[] = [];
    const uncertainPaths = this.store.memory.uncertainFilePaths();
    const quarantined = new Set<MemoryFilePath>();
    for (const item of uncertainPaths) {
      const parsed = memoryFilePath.safeParse(item);
      if (parsed.success) quarantined.add(parsed.data);
    }

    const candidates: MemoryFilePath[] = ['MEMORY.md', ...discoverTopicFiles(this.directory, warnings).map((item) => item.filePath)];
    const parsedFiles = new Map<MemoryFilePath, { exists: boolean; content: string; hash: string; entries: ReturnType<typeof memoryEntries> }>();
    const managedIdLocations = new Map<string, MemoryFilePath[]>();
    let readErrors = false;

    for (const filePath of candidates) {
      if (quarantined.has(filePath)) {
        warnings.push(`${filePath}: has an unresolved uncertain write and is quarantined.`);
        this.store.memory.removeFileIndex(filePath);
        continue;
      }
      try {
        const state = readMemoryFileState(this.directory, filePath);
        if (!state.exists) continue;
        const entries = memoryEntries(state.content, filePath, state.hash);
        parsedFiles.set(filePath, { ...state, entries });
        for (const entry of entries) {
          if (!entry.managed) continue;
          const list = managedIdLocations.get(entry.id) ?? [];
          list.push(filePath);
          managedIdLocations.set(entry.id, list);
        }
      } catch (error) {
        readErrors = true;
        quarantined.add(filePath);
        this.store.memory.removeFileIndex(filePath);
        warnings.push(error instanceof Error ? error.message : `${filePath}: invalid or unreadable memory file.`);
      }
    }

    // Quarantine files involved in cross-file duplicate managed IDs.
    for (const [entryId, locations] of managedIdLocations) {
      if (locations.length <= 1) continue;
      warnings.push(`Duplicate managed memory ID ${entryId} across ${locations.join(', ')}; quarantined until repaired.`);
      for (const filePath of locations) {
        quarantined.add(filePath);
        parsedFiles.delete(filePath);
        this.store.memory.removeFileIndex(filePath);
      }
    }

    const activeRawHashes = new Set<string>();
    const activeNormalizedHashes = new Set<string>();
    const activeManagedIds = new Set<string>();
    for (const parsed of parsedFiles.values()) {
      for (const entry of parsed.entries) {
        activeRawHashes.add(contentHash(entry.text));
        activeNormalizedHashes.add(normalizedMemoryHash(entry.text));
        if (entry.managed) activeManagedIds.add(entry.id);
      }
    }

    const indexed = new Map(this.store.memory.listIndexedFiles().map((item) => [item.filePath, item.contentHash]));
    const now = Date.now();

    for (const [filePath, parsed] of parsedFiles) {
      if (indexed.get(filePath) === parsed.hash) continue;
      this.store.memory.transaction(() => {
        for (const entry of parsed.entries) {
          const rawHash = contentHash(entry.text);
          const normHash = normalizedMemoryHash(entry.text);
          if (!entry.managed) continue;
          const existing = this.store.memory.getEntryMeta(entry.id);
          if (existing && !existing.forgotten && existing.rawHash === rawHash) {
            // Unchanged managed entry retains origin and authority, updating filePath if moved.
            if (existing.filePath !== filePath || existing.normalizedHash !== normHash) {
              this.store.memory.upsertEntryMeta({ ...existing, filePath, normalizedHash: normHash, updatedAt: now });
            }
          } else {
            // Externally modified or newly added managed entry upgrades to manual authority.
            this.store.memory.clearEvidenceForEntry(entry.id);
            this.store.memory.upsertEntryMeta({
              entryId: entry.id,
              filePath,
              origin: 'manual',
              normalizedHash: normHash,
              rawHash,
              pinned: existing?.pinned ?? false,
              category: existing?.category ?? 'detail',
              explicitCorrection: false,
              sourceThreadId: null,
              sourceRunId: null,
              sourceInputId: null,
              forgotten: false,
              accessCount: existing?.accessCount ?? 0,
              lastAccessedAt: existing?.lastAccessedAt ?? null,
              createdAt: existing?.createdAt ?? now,
              updatedAt: now,
            });
          }
        }
      });
      this.store.memory.replaceFileIndex(filePath, parsed.hash, topicFromPath(filePath), parsed.entries, now);
    }

    // Remove index entries for deleted files.
    for (const indexedPath of indexed.keys()) {
      if (!parsedFiles.has(indexedPath as MemoryFilePath)) {
        this.store.memory.removeFileIndex(indexedPath);
      }
    }

    // Mark confirmed external removals of managed IDs as forgotten only when the scan is healthy,
    // the managed ID was not moved, and neither rawHash nor normalizedHash still exists anywhere.
    if (!readErrors && quarantined.size === 0) {
      this.store.memory.transaction(() => {
        for (const meta of this.store.memory.listEntriesMeta()) {
          if (meta.forgotten || meta.entryId.startsWith('manual-')) continue;
          if (activeManagedIds.has(meta.entryId)) continue;
          const stillPresent = activeRawHashes.has(meta.rawHash) || (meta.normalizedHash !== null && activeNormalizedHashes.has(meta.normalizedHash));
          if (stillPresent) {
            this.store.memory.deleteEntryMeta(meta.entryId);
          } else {
            if (meta.normalizedHash) this.store.memory.suppressEntryEvidence(meta.entryId, meta.normalizedHash, 'external_removal', now);
            this.store.memory.upsertEntryMeta({ ...meta, forgotten: true, updatedAt: now });
          }
        }
      });
    }

    return { warnings, quarantined };
  }

  listTopics(): TopicSummary[] {
    const { warnings, quarantined } = this.syncIndex();
    return listTopicSummaries(this.directory, warnings, quarantined);
  }

  search(input: { query: string; topic?: string; limit?: number }): MemorySearchResult[] {
    this.syncIndex();
    const hits = this.store.memory.searchFts(input.query, { topic: input.topic, limit: input.limit });
    const versions = new Map<MemoryFilePath, string>();
    const results: MemorySearchResult[] = [];
    let totalChars = 0;
    const accessedIds: string[] = [];
    for (const hit of hits) {
      let version = versions.get(hit.filePath);
      if (version === undefined) {
        try {
          const state = readMemoryFileState(this.directory, hit.filePath);
          if (!state.exists) continue;
          version = state.hash;
          versions.set(hit.filePath, version);
        } catch {
          continue;
        }
      }
      if (results.length > 0 && totalChars + hit.content.length > MAX_SEARCH_CHARS) break;
      const meta = this.store.memory.getEntryMeta(hit.entryId);
      results.push({
        entryId: hit.entryId,
        topic: hit.topic,
        filePath: hit.filePath,
        version,
        text: hit.content,
        updatedAt: meta?.updatedAt ?? Date.now(),
      });
      totalChars += hit.content.length;
      if (meta) accessedIds.push(meta.entryId);
    }
    this.store.memory.recordAccess(accessedIds);
    return results;
  }

  readTopic(topic: TopicSlug): {
    topic: TopicSlug;
    filePath: MemoryFilePath;
    content: string;
    version: string;
    bytes: number;
    entries: { id: string; text: string }[];
  } {
    const filePath = topicFilePath(topic);
    const { quarantined } = this.syncIndex();
    if (quarantined.has(filePath)) {
      throw new HttpError(409, `${filePath} 存在未解决的冲突或损坏标记，请先人工核查。`);
    }
    const state = readMemoryFileState(this.directory, filePath);
    if (!state.exists) throw new HttpError(404, '找不到这个主题记忆文件。');
    const entries = memoryEntries(state.content, filePath, state.hash);
    this.store.memory.recordAccess(entries.filter((entry) => entry.managed).map((entry) => entry.id));
    return {
      topic,
      filePath,
      content: state.content,
      version: state.hash,
      bytes: Buffer.byteLength(state.content),
      entries: entries.map(({ id, text }) => ({ id, text })),
    };
  }

  applyEntryChange(input: {
    operationKey: string;
    source: 'tool' | 'auto_distill' | 'consolidation';
    origin: MemoryOrigin;
    runId: string | null;
    threadId: string | null;
    taskId?: number;
    version: string;
    change: z.infer<typeof memoryChange>;
    category?: MemoryCategory;
    pinned?: boolean;
    explicitCorrection?: boolean;
    sourceInputId?: number | null;
    evidence?: Omit<z.infer<typeof memoryEvidenceRow>, 'entryId'>[];
  }): {
    result: string;
    entryId: string;
    filePath: MemoryFilePath;
    version: string;
    batchId: string | null;
    noop: boolean;
  } {
    const parsedChange = memoryChange.parse(input.change);
    const filePath = topicFilePath(parsedChange.topic);
    const { quarantined } = this.syncIndex();
    if (quarantined.has(filePath)) {
      throw new HttpError(409, `${filePath} 存在未解决的不确定写入或格式错误，请核查后再试。`);
    }

    const existingBatch = this.store.memory.getBatchByKey(input.operationKey);
    if (existingBatch) {
      if (existingBatch.state === 'completed') {
        const files = this.store.memory.getBatchFiles(existingBatch.id);
        const targetFile = files[0];
        const plan = batchPlanSchema.parse(JSON.parse(existingBatch.plan));
        const rev = plan.revisions[0];
        const resultText = input.taskId !== undefined ? this.store.toolReceipt(input.taskId) : undefined;
        return {
          result: resultText ?? JSON.stringify({
            message: parsedChange.action === 'forget_memory' ? 'Memory removed.' : 'Memory saved.',
            id: rev?.entryId ?? '',
            filePath,
            text: rev?.afterEntryText ?? rev?.beforeEntryText ?? '',
            version: targetFile?.afterHash ?? '',
          }),
          entryId: rev?.entryId ?? '',
          filePath,
          version: targetFile?.afterHash ?? '',
          batchId: existingBatch.id,
          noop: false,
        };
      }
      if (existingBatch.state === 'pending' && this.#recoverBatch(existingBatch.id)) {
        return this.applyEntryChange(input);
      }
      throw new HttpError(409, 'Previous memory write has an uncertain outcome. Inspect memory files before starting a new task.');
    }

    const state = readMemoryFileState(this.directory, filePath);
    const before = state.content;
    const version = state.hash;
    const entries = state.exists ? memoryEntries(before, filePath, version) : [];
    if (version !== input.version) {
      throw new HttpError(409, `${filePath} changed. Read the current entries and retry with this version: ${JSON.stringify({ filePath, version, entries: entries.map(({ id, text }) => ({ id, text })) })}`);
    }

    const existing = parsedChange.action === 'remember'
      ? undefined
      : required(entries.find((entry) => entry.id === parsedChange.id
        || (!entry.managed && `manual-${entry.start}-${contentHash(entry.text).slice(0, 12)}` === parsedChange.id)), 'Memory entry not found.');
    const existingMeta = existing?.managed ? this.store.memory.getEntryMeta(existing.id) : undefined;

    if (input.source === 'auto_distill') {
      if (parsedChange.action === 'forget_memory') {
        throw new HttpError(403, 'Background distillation is not allowed to delete memory entries.');
      }
      if (existing && (!existing.managed || !existingMeta || existingMeta.origin !== 'auto_distill' || existingMeta.pinned || existingMeta.explicitCorrection)) {
        throw new HttpError(403, 'Background distillation cannot overwrite manual, pinned, or user-confirmed memories.');
      }
    }

    const duplicate = parsedChange.action === 'forget_memory'
      ? undefined
      : entries.find((entry) => entry.id !== existing?.id && normalizeMemoryText(entry.text) === normalizeMemoryText(parsedChange.text));
    if (duplicate && existing) {
      throw new HttpError(409, `This text already exists as ${duplicate.id}. Remove the obsolete entry to merge memories.`);
    }
    if (duplicate) {
      const payload = JSON.stringify({ message: 'Memory already exists.', id: duplicate.id, filePath, text: duplicate.text, version });
      this.store.memory.transaction(() => {
        for (const item of input.evidence ?? []) this.store.memory.addEvidence({ ...item, entryId: duplicate.id });
      });
      if (input.taskId !== undefined) this.store.recordMemoryNoop(input.taskId, payload);
      return { result: payload, entryId: duplicate.id, filePath, version, batchId: null, noop: true };
    }

    const id = existing && existing.managed ? existing.id : randomUUID();
    const replacement = parsedChange.action === 'forget_memory' ? '' : block(id, parsedChange.text);
    const fallbackHeader = parsedChange.topic ? topicTemplate(parsedChange.topic).trimEnd() : MEMORY_TEMPLATE.trimEnd();
    const after = existing
      ? before.slice(0, existing.start) + replacement + before.slice(existing.end)
      : `${before.trimEnd() || fallbackHeader}\n\n${replacement}\n`;
    if (Buffer.byteLength(after) > MEMORY_FILE_LIMIT) {
      throw new HttpError(413, `${filePath} exceeds 32 KiB. Move details to a topic file or shorten existing entries first.`);
    }

    const afterHash = contentHash(after);
    const entryText = parsedChange.action === 'forget_memory' ? required(existing).text : parsedChange.text;
    const now = Date.now();
    const beforeMetadata: EntryMetaSnapshot[] = existingMeta ? [toMetaSnapshot(existingMeta)] : [];
    const nextMeta: EntryMetaSnapshot = {
      entryId: id,
      filePath,
      origin: input.origin,
      normalizedHash: normalizedMemoryHash(entryText),
      rawHash: contentHash(entryText),
      pinned: input.pinned ?? existingMeta?.pinned ?? false,
      category: input.category ?? existingMeta?.category ?? 'detail',
      explicitCorrection: input.explicitCorrection ?? (input.origin === 'explicit_tool' && parsedChange.action === 'update_memory' ? true : existingMeta?.explicitCorrection ?? false),
      sourceThreadId: input.threadId ?? existingMeta?.sourceThreadId ?? null,
      sourceRunId: input.runId ?? existingMeta?.sourceRunId ?? null,
      sourceInputId: input.sourceInputId ?? existingMeta?.sourceInputId ?? null,
      forgotten: parsedChange.action === 'forget_memory',
      createdAt: existingMeta?.createdAt ?? now,
      updatedAt: now,
    };

    const resultPayload = JSON.stringify({
      message: parsedChange.action === 'forget_memory' ? 'Memory removed.' : 'Memory saved.',
      id,
      filePath,
      text: entryText,
      version: afterHash,
    });

    const batchId = randomUUID();
    const revisionId = randomUUID();
    const summary = summarizeMutation(parsedChange.action, entryText);
    const plan: z.infer<typeof batchPlanSchema> = {
      kind: 'entry_change',
      evidence: input.evidence?.map((item) => ({ ...item, entryId: id })),
      taskId: input.taskId,
      runId: input.runId,
      threadId: input.threadId,
      summary,
      revisions: [{
        id: revisionId,
        filePath,
        entryId: id,
        action: parsedChange.action,
        beforeEntryText: existing?.text ?? null,
        afterEntryText: parsedChange.action === 'forget_memory' ? null : parsedChange.text,
        beforeMetadata,
        afterMetadata: [nextMeta],
      }],
    };

    this.store.memory.transaction(() => {
      if (input.taskId !== undefined && input.runId) {
        this.store.prepareMemoryWrite({
          taskId: input.taskId,
          runId: input.runId,
          filePath,
          batchId,
          beforeHash: version,
          afterHash,
          result: resultPayload,
          entryId: id,
          contentHash: contentHash(entryText),
          action: parsedChange.action,
          state: 'pending',
        });
      }
      this.store.memory.createPendingBatch({
        id: batchId,
        operationKey: input.operationKey,
        plan: JSON.stringify(plan),
        source: input.source,
        files: [{
          filePath,
          beforeExists: state.exists,
          afterExists: true,
          beforeHash: version,
          afterHash,
          beforeContent: before,
          afterContent: after,
        }],
        now,
      });
    });

    let writtenCount = 0;
    try {
      writeFileAtomically(this.directory, filePath, after, version, true);
      writtenCount += 1;
      this.#finalizeBatch(batchId, plan, input.source);
      if (input.source === 'auto_distill') this.store.memory.incrementAutoWrites(1);
      return { result: resultPayload, entryId: id, filePath, version: afterHash, batchId, noop: false };
    } catch (error) {
      this.#abortBatchOnError(batchId, error, writtenCount, input.taskId);
      throw error;
    }
  }

  applyMultiFileBatch(input: {
    operationKey: string;
    source: 'consolidation' | 'revert';
    summary: string;
    /** Ordered list of file writes: for moves, put destination file BEFORE source file so an interruption never loses data. */
    files: {
      filePath: MemoryFilePath;
      expectedVersion: string;
      afterExists: boolean;
      afterContent: string;
      beforeMetadata: MemoryEntryMeta[];
      afterMetadata: MemoryEntryMeta[];
      action: 'consolidate' | 'revert';
    }[];
  }): { batchId: string; versions: Record<string, string> } {
    if (!input.files.length) throw new HttpError(400, 'Multi-file batch requires at least one file.');
    const { quarantined } = this.syncIndex();
    const existingBatch = this.store.memory.getBatchByKey(input.operationKey);
    if (existingBatch) {
      if (existingBatch.state === 'completed') {
        const rows = this.store.memory.getBatchFiles(existingBatch.id);
        return {
          batchId: existingBatch.id,
          versions: Object.fromEntries(rows.map((row) => [row.filePath, row.afterHash])),
        };
      }
      if (existingBatch.state === 'pending' && this.#recoverBatch(existingBatch.id)) {
        return this.applyMultiFileBatch(input);
      }
      throw new HttpError(409, 'Previous multi-file memory batch has an uncertain outcome.');
    }

    // Preflight all files before persisting journal or performing any disk write.
    const verifiedFiles: {
      filePath: MemoryFilePath;
      beforeExists: boolean;
      afterExists: boolean;
      beforeHash: string;
      afterHash: string;
      beforeContent: string;
      afterContent: string;
      beforeMetadata: EntryMetaSnapshot[];
      afterMetadata: EntryMetaSnapshot[];
      action: 'consolidate' | 'revert';
    }[] = [];

    for (const file of input.files) {
      if (quarantined.has(file.filePath)) {
        throw new HttpError(409, `${file.filePath} 处于隔离状态，无法参与跨文件整理。`);
      }
      if (file.afterExists && Buffer.byteLength(file.afterContent) > MEMORY_FILE_LIMIT) {
        throw new HttpError(413, `${file.filePath} 超过 32 KiB 容量上限。`);
      }
      const state = readMemoryFileState(this.directory, file.filePath);
      if (state.hash !== file.expectedVersion) {
        throw new HttpError(409, `${file.filePath} 已发生变化，请重新读取后再整理。`);
      }
      if (file.afterExists) {
        // Validate Markdown markers before writing.
        memoryEntries(file.afterContent, file.filePath, contentHash(file.afterContent));
      }
      verifiedFiles.push({
        filePath: file.filePath,
        beforeExists: state.exists,
        afterExists: file.afterExists,
        beforeHash: state.hash,
        afterHash: contentHash(file.afterExists ? file.afterContent : ''),
        beforeContent: state.content,
        afterContent: file.afterExists ? file.afterContent : '',
        beforeMetadata: file.beforeMetadata.map(toMetaSnapshot),
        afterMetadata: file.afterMetadata.map(toMetaSnapshot),
        action: file.action,
      });
    }

    const batchId = randomUUID();
    const now = Date.now();
    const plan: z.infer<typeof batchPlanSchema> = {
      kind: input.source === 'consolidation' ? 'consolidate' : 'revert',
      runId: null,
      threadId: null,
      summary: input.summary,
      revisions: verifiedFiles.map((file) => ({
        id: randomUUID(),
        filePath: file.filePath,
        entryId: null,
        action: file.action,
        beforeEntryText: null,
        afterEntryText: null,
        beforeMetadata: file.beforeMetadata,
        afterMetadata: file.afterMetadata,
      })),
    };

    this.store.memory.createPendingBatch({
      id: batchId,
      operationKey: input.operationKey,
      plan: JSON.stringify(plan),
      source: input.source,
      files: verifiedFiles.map((file) => ({
        filePath: file.filePath,
        beforeExists: file.beforeExists,
        afterExists: file.afterExists,
        beforeHash: file.beforeHash,
        afterHash: file.afterHash,
        beforeContent: file.beforeContent,
        afterContent: file.afterContent,
      })),
      now,
    });

    let writtenCount = 0;
    try {
      for (const file of verifiedFiles) {
        writeFileAtomically(this.directory, file.filePath, file.afterContent, file.beforeHash, file.afterExists);
        writtenCount += 1;
      }
      this.#finalizeBatch(batchId, plan, input.source);
      return {
        batchId,
        versions: Object.fromEntries(verifiedFiles.map((file) => [file.filePath, file.afterHash])),
      };
    } catch (error) {
      this.#abortBatchOnError(batchId, error, writtenCount);
      throw error;
    }
  }

  listUncertainBatches(): UncertainBatchSummary[] {
    this.recover();
    return this.store.memory.uncertainBatches().map((batch) => {
      const files = this.store.memory.getBatchFiles(batch.id).map((file) => {
        const path = memoryFilePath.parse(file.filePath);
        let currentExists = false;
        let currentHash: string | null = null;
        try {
          const state = readMemoryFileState(this.directory, path);
          currentExists = state.exists;
          currentHash = state.hash;
        } catch {
          currentHash = null;
        }
        return {
          filePath: path,
          beforeExists: file.beforeExists,
          afterExists: file.afterExists,
          beforeHash: file.beforeHash,
          afterHash: file.afterHash,
          currentExists,
          currentHash,
          beforeContent: file.beforeContent,
          afterContent: file.afterContent,
        };
      });
      return { id: batch.id, source: batch.source, createdAt: batch.createdAt, files };
    });
  }

  resolveUncertainBatch(batchId: string, decision: 'accept_current' | 'restore_before',
    expectedFiles: Pick<UncertainBatchSummary['files'][number], 'filePath' | 'currentHash' | 'currentExists'>[]): { batchId: string; resolved: boolean } {
    this.recover();
    const batch = required(this.store.memory.getBatch(batchId), '找不到这个不确定记忆批次。');
    if (batch.state !== 'uncertain') {
      throw new HttpError(409, '该记忆批次已处理。');
    }
    const files = this.store.memory.getBatchFiles(batchId);
    const plan = batchPlanSchema.parse(JSON.parse(batch.plan));
    const now = Date.now();
    // Check every path against the snapshot the user reviewed before writing any file.
    const states = files.map((file) => {
      const path = memoryFilePath.parse(file.filePath);
      let currentExists = false;
      let currentHash: string | null = null;
      try {
        const current = readMemoryFileState(this.directory, path);
        currentExists = current.exists;
        currentHash = current.hash;
      } catch {
        currentExists = false;
        currentHash = null;
      }
      const expected = expectedFiles.find((item) => item.filePath === path);
      if (files.length !== expectedFiles.length || !expected || expected.currentExists !== currentExists
        || expected.currentHash !== currentHash) {
        throw new HttpError(409, '记忆文件已变化，请刷新并重新核对后再处理。');
      }
      return { file, path, currentExists, currentHash };
    });
    if (decision === 'restore_before') {
      for (const { file, path, currentExists, currentHash } of states) {
        if (currentHash === null || currentExists !== file.beforeExists || currentHash !== file.beforeHash) {
          writeFileAtomically(this.directory, path, file.beforeContent, currentHash, file.beforeExists);
        }
      }
      this.store.memory.transaction(() => {
        this.store.memory.setBatchState(batchId, 'failed', now);
        if (plan.taskId !== undefined) this.store.deleteMemoryWrite(plan.taskId);
      });
    } else {
      this.store.memory.transaction(() => {
        this.store.memory.setBatchState(batchId, 'completed', now);
        if (plan.taskId !== undefined) this.store.deleteMemoryWrite(plan.taskId);
      });
    }
    this.syncIndex();
    return { batchId, resolved: true };
  }

  replaceMemoryFileFromUi(input: { filePath: MemoryFilePath; content: string; version: string; afterExists?: boolean }): {
    filePath: MemoryFilePath;
    content: string;
    version: string;
    bytes: number;
  } {
    const afterExists = input.afterExists ?? true;
    const filePath = memoryFilePath.parse(input.filePath);
    const { quarantined } = this.syncIndex();
    if (quarantined.has(filePath)) {
      // Allow UI save to repair malformed markers, but block if there is an unresolved uncertain batch.
      if (this.store.memory.uncertainFilePaths().has(filePath)) {
        throw new HttpError(409, `${filePath} 存在未解决的不确定写入，请先人工核查。`);
      }
    }
    if (afterExists) {
      if (Buffer.byteLength(input.content) > MEMORY_FILE_LIMIT) {
        throw new HttpError(413, '文件超过容量上限，请缩短内容后保存。');
      }
      try { memoryEntries(input.content, filePath, contentHash(input.content)); }
      catch { throw new HttpError(400, '记忆条目标记无效或编号重复，请保留完整的条目注释。'); }
    }
    const state = readMemoryFileState(this.directory, filePath);
    if (afterExists && state.exists && state.content === input.content) {
      return { filePath, content: state.content, version: state.hash, bytes: Buffer.byteLength(state.content) };
    }
    if (!afterExists && !state.exists) {
      return { filePath, content: '', version: state.hash, bytes: 0 };
    }
    if (state.hash !== input.version) {
      throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
    }

    const now = Date.now();
    const beforeMeta = this.store.memory.listEntriesMeta(filePath).filter((item) => !item.forgotten).map(toMetaSnapshot);
    const beforeMetaMap = new Map(beforeMeta.map((item) => [item.entryId, item]));
    const nextEntries = afterExists ? memoryEntries(input.content, filePath, contentHash(input.content)) : [];
    const nextRawHashes = new Set(nextEntries.map((entry) => contentHash(entry.text)));
    const nextNormHashes = new Set(nextEntries.map((entry) => normalizedMemoryHash(entry.text)));
    const nextManagedIds = new Set<string>();
    const afterMeta: EntryMetaSnapshot[] = [];
    const clearEvidence: string[] = [];

    for (const entry of nextEntries) {
      if (!entry.managed) continue;
      nextManagedIds.add(entry.id);
      const rawHash = contentHash(entry.text);
      const normHash = normalizedMemoryHash(entry.text);
      const prev = beforeMetaMap.get(entry.id);
      if (prev && prev.rawHash === rawHash) {
        afterMeta.push({ ...prev, normalizedHash: normHash });
      } else {
        clearEvidence.push(entry.id);
        afterMeta.push({
          entryId: entry.id,
          filePath,
          origin: 'manual',
          normalizedHash: normHash,
          rawHash,
          pinned: prev?.pinned ?? false,
          category: prev?.category ?? 'detail',
          explicitCorrection: false,
          sourceThreadId: null,
          sourceRunId: null,
          sourceInputId: null,
          forgotten: false,
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
        });
      }
    }
    for (const prev of beforeMeta) {
      if (nextManagedIds.has(prev.entryId)) continue;
      const stillPresent = nextRawHashes.has(prev.rawHash) || (prev.normalizedHash !== null && nextNormHashes.has(prev.normalizedHash));
      if (!stillPresent) {
        afterMeta.push({ ...prev, forgotten: true, updatedAt: now });
      }
    }

    const afterContent = afterExists ? input.content : '';
    const afterHash = contentHash(afterContent);
    const batchId = randomUUID();
    const plan: z.infer<typeof batchPlanSchema> = {
      kind: 'replace_file',
      clearEvidence,
      runId: null,
      threadId: null,
      summary: afterExists ? `手动编辑 ${filePath}` : `删除主题文件 ${filePath}`,
      revisions: [{
        id: randomUUID(),
        filePath,
        entryId: null,
        action: 'replace_file',
        beforeEntryText: null,
        afterEntryText: null,
        beforeMetadata: beforeMeta,
        afterMetadata: afterMeta,
      }],
    };

    this.store.memory.createPendingBatch({
      id: batchId,
      operationKey: `ui:${batchId}`,
      plan: JSON.stringify(plan),
      source: 'ui',
      files: [{
        filePath,
        beforeExists: state.exists,
        afterExists,
        beforeHash: state.hash,
        afterHash,
        beforeContent: state.content,
        afterContent,
      }],
      now,
    });

    let writtenCount = 0;
    try {
      writeFileAtomically(this.directory, filePath, afterContent, state.hash, afterExists);
      writtenCount += 1;
      this.#finalizeBatch(batchId, plan, 'ui');
      return { filePath, content: afterContent, version: afterHash, bytes: Buffer.byteLength(afterContent) };
    } catch (error) {
      this.#abortBatchOnError(batchId, error, writtenCount);
      throw error;
    }
  }

  revertRevision(revisionId: string): { batchId: string; revertedRevisionId: string; filePath: MemoryFilePath; version: string } {
    this.syncIndex();
    const target = required(this.store.memory.getRevision(revisionId), '找不到这条记忆变更记录。');
    if (target.revertedAt !== null) {
      throw new HttpError(409, '这条变更已经撤销。');
    }
    const batchRevisions = this.store.memory.getRevisionsByBatch(target.batchId);
    if (batchRevisions.length > 1) {
      const batchResult = this.revertBatch(target.batchId);
      return { batchId: batchResult.batchId, revertedRevisionId: target.id, filePath: target.filePath, version: batchResult.versions[target.filePath] ?? '' };
    }
    const planned = this.#planRevisionUndo(target);
    const batchId = randomUUID();
    const now = Date.now();
    const plan: z.infer<typeof batchPlanSchema> = {
      kind: 'revert',
      runId: null,
      threadId: target.threadId,
      summary: `撤销：${target.summary}`,
      revertedRevisionId: target.id,
      revertedBatchId: target.batchId,
      revisions: [{
        id: randomUUID(),
        filePath: target.filePath,
        entryId: target.entryId,
        action: 'revert',
        beforeEntryText: target.afterEntryText,
        afterEntryText: target.beforeEntryText,
        beforeMetadata: planned.currentMetadata,
        afterMetadata: planned.restoredMetadata,
      }],
    };
    this.store.memory.createPendingBatch({
      id: batchId,
      operationKey: `revert:${target.id}:${batchId}`,
      plan: JSON.stringify(plan),
      source: 'revert',
      files: [{
        filePath: target.filePath,
        beforeExists: planned.currentExists,
        afterExists: planned.restoredExists,
        beforeHash: planned.currentHash,
        afterHash: planned.restoredHash,
        beforeContent: planned.currentContent,
        afterContent: planned.restoredContent,
      }],
      now,
    });
    let writtenCount = 0;
    try {
      writeFileAtomically(this.directory, target.filePath, planned.restoredContent, planned.currentHash, planned.restoredExists);
      writtenCount += 1;
      this.#finalizeBatch(batchId, plan, 'revert');
      return { batchId, revertedRevisionId: target.id, filePath: target.filePath, version: planned.restoredHash };
    } catch (error) {
      this.#abortBatchOnError(batchId, error, writtenCount);
      throw error;
    }
  }

  revertBatch(targetBatchId: string): { batchId: string; versions: Record<string, string> } {
    this.syncIndex();
    const revisions = this.store.memory.getRevisionsByBatch(targetBatchId);
    if (!revisions.length) throw new HttpError(404, '找不到这个记忆变更批次。');
    if (revisions.every((item) => item.revertedAt !== null)) throw new HttpError(409, '这个变更批次已经撤销。');

    // Preflight every affected file before the first disk write.
    // Reverse order mirrors the original write sequence (e.g. restore MEMORY.md before removing archive.md)
    // so an interruption during revert duplicates rather than loses entries.
    const plannedFiles = [...revisions].reverse().map((rev) => ({ rev, planned: this.#planRevisionUndo(rev) }));
    const batchId = randomUUID();
    const now = Date.now();
    const plan: z.infer<typeof batchPlanSchema> = {
      kind: 'revert',
      runId: null,
      threadId: revisions[0]?.threadId ?? null,
      summary: `撤销批次：${revisions[0]?.summary ?? targetBatchId}`,
      revertedBatchId: targetBatchId,
      revisions: plannedFiles.map(({ rev, planned }) => ({
        id: randomUUID(),
        filePath: rev.filePath,
        entryId: rev.entryId,
        action: 'revert',
        beforeEntryText: rev.afterEntryText,
        afterEntryText: rev.beforeEntryText,
        beforeMetadata: planned.currentMetadata,
        afterMetadata: planned.restoredMetadata,
      })),
    };
    this.store.memory.createPendingBatch({
      id: batchId,
      operationKey: `revert-batch:${targetBatchId}:${batchId}`,
      plan: JSON.stringify(plan),
      source: 'revert',
      files: plannedFiles.map(({ rev, planned }) => ({
        filePath: rev.filePath,
        beforeExists: planned.currentExists,
        afterExists: planned.restoredExists,
        beforeHash: planned.currentHash,
        afterHash: planned.restoredHash,
        beforeContent: planned.currentContent,
        afterContent: planned.restoredContent,
      })),
      now,
    });
    let writtenCount = 0;
    try {
      for (const { rev, planned } of plannedFiles) {
        writeFileAtomically(this.directory, rev.filePath, planned.restoredContent, planned.currentHash, planned.restoredExists);
        writtenCount += 1;
      }
      this.#finalizeBatch(batchId, plan, 'revert');
      return {
        batchId,
        versions: Object.fromEntries(plannedFiles.map(({ rev, planned }) => [rev.filePath, planned.restoredHash])),
      };
    } catch (error) {
      this.#abortBatchOnError(batchId, error, writtenCount);
      throw error;
    }
  }

  #planRevisionUndo(target: StoredMemoryRevision): {
    currentExists: boolean;
    currentContent: string;
    currentHash: string;
    restoredExists: boolean;
    restoredContent: string;
    restoredHash: string;
    currentMetadata: EntryMetaSnapshot[];
    restoredMetadata: EntryMetaSnapshot[];
  } {
    if (this.store.memory.uncertainFilePaths().has(target.filePath)) {
      throw new HttpError(409, `${target.filePath} 存在未解决的不确定写入，无法撤销。`);
    }
    const state = readMemoryFileState(this.directory, target.filePath);
    const beforeMeta = parseMetaSnapshots(target.beforeMetadata);
    const afterMeta = parseMetaSnapshots(target.afterMetadata);

    // Fast path: exact file match (and check metadata did not diverge unexpectedly).
    if (state.exists === target.afterExists && state.hash === target.afterHash) {
      const currentMetaList: EntryMetaSnapshot[] = [];
      for (const expected of afterMeta) {
        const current = this.store.memory.getEntryMeta(expected.entryId);
        if (current) {
          if (current.rawHash !== expected.rawHash || current.forgotten !== expected.forgotten) {
            throw new HttpError(409, '记忆元数据已发生后续变化，无法直接撤销，请手动核对。');
          }
          currentMetaList.push(toMetaSnapshot(current));
        }
      }
      return {
        currentExists: state.exists,
        currentContent: state.content,
        currentHash: state.hash,
        restoredExists: target.beforeExists,
        restoredContent: target.beforeContent,
        restoredHash: target.beforeHash,
        currentMetadata: currentMetaList,
        restoredMetadata: beforeMeta,
      };
    }

    // Subsequent-edit path: entry-level inverse mutation for single-entry revisions.
    if (!target.entryId || target.action === 'replace_file' || target.action === 'consolidate' || target.action === 'revert' || !state.exists) {
      throw new HttpError(409, '文件已发生后续修改，无法安全整文件撤销，请手动核对。');
    }
    const entries = memoryEntries(state.content, target.filePath, state.hash);
    const currentEntry = entries.find((entry) => entry.id === target.entryId);
    const currentMeta = this.store.memory.getEntryMeta(target.entryId);
    const currentMetadata = currentMeta ? [toMetaSnapshot(currentMeta)] : [];
    let restoredContent: string;

    if (target.action === 'remember') {
      if (!currentEntry || currentEntry.text !== target.afterEntryText) {
        throw new HttpError(409, '该记忆条目已被后续修改或移除，无法自动撤销。');
      }
      restoredContent = (state.content.slice(0, currentEntry.start) + state.content.slice(currentEntry.end)).replaceAll(/\n{3,}/g, '\n\n');
    } else if (target.action === 'update_memory') {
      if (!currentEntry || currentEntry.text !== target.afterEntryText || target.beforeEntryText === null) {
        throw new HttpError(409, '该记忆条目已被后续修改或移除，无法自动撤销。');
      }
      restoredContent = state.content.slice(0, currentEntry.start) + block(target.entryId, target.beforeEntryText) + state.content.slice(currentEntry.end);
    } else if (target.action === 'forget_memory') {
      if (target.beforeEntryText === null) throw new HttpError(409, '缺少被删除条目的原始正文，无法自动恢复。');
      if (currentEntry || entries.some((entry) => normalizeMemoryText(entry.text) === normalizeMemoryText(target.beforeEntryText!))) {
        throw new HttpError(409, '文件中已存在相同或冲突的记忆条目，无法自动撤销。');
      }
      restoredContent = `${state.content.trimEnd()}\n\n${block(target.entryId, target.beforeEntryText)}\n`;
    } else {
      throw new HttpError(409, '此变更不支持条目级撤销。');
    }

    if (Buffer.byteLength(restoredContent) > MEMORY_FILE_LIMIT) {
      throw new HttpError(413, '撤销后文件超过 32 KiB 容量上限，请先清理空间。');
    }
    return {
      currentExists: true,
      currentContent: state.content,
      currentHash: state.hash,
      restoredExists: true,
      restoredContent,
      restoredHash: contentHash(restoredContent),
      currentMetadata,
      restoredMetadata: beforeMeta,
    };
  }
}

export class WorkspaceMemory {
  readonly directory: string;
  readonly store: Store;
  readonly service: MemoryMutationService;

  constructor(directory: string, store: Store) {
    this.directory = directory;
    this.store = store;
    this.service = new MemoryMutationService(directory, store);
  }

  recover(): void {
    this.service.recover();
  }

  syncIndex() {
    return this.service.syncIndex();
  }

  listTopics(): TopicSummary[] {
    return this.service.listTopics();
  }

  search(runId: string, input: { query: string; topic?: string; limit?: number }): MemorySearchResult[] {
    const parent = required(this.store.getRun(runId));
    if (!isPrivateConversationRun(this.store, parent)) {
      throw new HttpError(403, 'Memory tools are available only in private user conversations.');
    }
    return this.service.search(input);
  }

  readTopic(runId: string, topic: TopicSlug) {
    const parent = required(this.store.getRun(runId));
    if (!isPrivateConversationRun(this.store, parent)) {
      throw new HttpError(403, 'Memory tools are available only in private user conversations.');
    }
    return this.service.readTopic(topic);
  }

  change(input: { taskId: number; runId: string; version: string; change: z.infer<typeof memoryChange> }): string {
    const parent = required(this.store.getRun(input.runId));
    if (!isPrivateConversationRun(this.store, parent)) {
      throw new HttpError(403, 'Memory tools are available only in private user conversations.');
    }
    if (parent.cancelRequested || isTerminal(parent.status) || this.store.isSuperseding(parent)) {
      throw new HttpError(409, 'The task has stopped or changed.');
    }
    const previous = this.store.getMemoryWrite(input.taskId);
    if (previous) {
      if (previous.runId !== input.runId) throw new HttpError(409, 'Memory receipt belongs to another task.');
      if (previous.state === 'completed') return previous.result;
      if (previous.state === 'pending') {
        if (previous.batchId) {
          this.service.recover();
          const refreshed = this.store.getMemoryWrite(input.taskId);
          if (refreshed?.state === 'completed') return refreshed.result;
        } else {
          this.service.recover();
          const refreshed = this.store.getMemoryWrite(input.taskId);
          if (refreshed?.state === 'completed') return refreshed.result;
        }
      }
      throw new HttpError(409, 'Previous memory write has an uncertain outcome. Inspect MEMORY.md before starting a new task.');
    }
    return this.service.applyEntryChange({
      operationKey: `pi-tool:${input.taskId}`,
      source: 'tool',
      origin: 'explicit_tool',
      runId: parent.id,
      threadId: parent.threadId,
      taskId: input.taskId,
      version: input.version,
      change: input.change,
    }).result;
  }
}

export { MEMORY_HOT_SOFT_TARGET };
