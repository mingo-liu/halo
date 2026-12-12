import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Store } from '../storage/store.ts';
import { HttpError, required } from '../errors.ts';
import { isTerminal } from '../../../packages/contracts/index.ts';
import { workspaceFileLimits } from '../../../packages/contracts/workspace.ts';
import type { WorkspaceFileName } from '../../../packages/contracts/workspace.ts';

export const SOUL_TEMPLATE = `# SOUL

This file defines Halo's personality, values, judgment, and communication style.
Halo reads it at the start of each new task and follows it within the bounds of its built-in rules and the user's current instructions.
The user can edit this file directly or explicitly ask Halo to update it.

Be clear, candid, and concise. Explain uncertainty and give reasons for disagreement.
`;
export const MEMORY_TEMPLATE = `# MEMORY

This file stores user-confirmed facts, decisions, and agreements that remain useful across conversations.
Halo summarizes, saves, updates, or removes memories at the user's request. Memories suggested by Halo require user confirmation before saving.
The user can review and edit this file at any time. Changes take effect at the start of the next applicable task.
Keep entries concise and specific. Avoid temporary progress, unconfirmed assumptions, and credentials.

## Memories
`;
export const contextSnapshot = z.object({ soul: z.string(), memory: z.string(), version: z.string(), warnings: z.string().array() });
export const memoryWrite = z.object({
  taskId: z.number(), runId: z.string(), beforeHash: z.string(), afterHash: z.string(),
  result: z.string(), entryId: z.string(), contentHash: z.string(), action: z.enum(['remember', 'update_memory', 'forget_memory']),
  state: z.enum(['pending', 'completed', 'uncertain']),
});
export const memoryChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('remember'), text: z.string().trim().min(1).max(2000) }),
  z.object({ action: z.literal('update_memory'), id: z.string().min(1), text: z.string().trim().min(1).max(2000) }),
  z.object({ action: z.literal('forget_memory'), id: z.string().min(1) }),
]);
export function workspaceDirectory(configured?: string) {
  const value = configured?.trim() || process.env.HALO_WORKSPACE_DIR?.trim();
  return value ? resolve(value) : join(homedir(), '.halo', 'workspace');
}
export function contentHash(text: string) { return createHash('sha256').update(text).digest('hex'); }
export function initializeWorkspace(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const templates = { 'SOUL.md': SOUL_TEMPLATE, 'MEMORY.md': MEMORY_TEMPLATE };
  for (const [name, text] of Object.entries(templates)) {
    try { writeFileSync(join(directory, name), text, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
  }
}
function hasCode(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code;
}
export function readWorkspaceFile(directory: string, name: 'SOUL.md' | 'MEMORY.md'): string {
  let fd: number;
  try { fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (hasCode(error, 'ENOENT')) return '';
    throw new Error(`${name}: unable to open a regular file.`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${name}: expected a regular file.`);
    const limit = workspaceFileLimits[name];
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error(`${name}: exceeds ${limit / 1024} KiB; shorten the file.`);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)); }
    catch { throw new Error(`${name}: invalid UTF-8.`); }
  } finally { closeSync(fd); }
}
export function replaceWorkspaceFile(directory: string, name: WorkspaceFileName, content: string, version: string): void {
  if (Buffer.byteLength(content) > workspaceFileLimits[name]) throw new HttpError(413, '文件超过容量上限，请缩短内容后保存。');
  const current = readWorkspaceFile(directory, name);
  if (current === content) return;
  if (contentHash(current) !== version) throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    // Synchronous replacement serializes browser saves with agent writes in this process.
    if (contentHash(readWorkspaceFile(directory, name)) !== version) throw new HttpError(409, '文件已有新版本，草稿已保留。请核对最新内容后重新编辑。');
    renameSync(temporary, join(directory, name));
    const directoryFd = openSync(directory, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
export function loadWorkspaceContext(directory: string, includeMemory: boolean): z.infer<typeof contextSnapshot> {
  const warnings: string[] = [];
  function read(name: 'SOUL.md' | 'MEMORY.md') {
    try { return readWorkspaceFile(directory, name); }
    catch (error) { warnings.push(error instanceof Error ? error.message : `${name}: unable to read.`); return ''; }
  }
  const soul = read('SOUL.md');
  const memory = includeMemory ? read('MEMORY.md') : '';
  return { soul, memory, version: contentHash(memory), warnings };
}

// Unmanaged paragraphs remain editable without requiring users to add metadata.
export function memoryEntries(markdown: string) {
  const heading = /^## Memories\r?$/m.exec(markdown);
  const bodyStart = heading ? heading.index + heading[0].length + 1 : 0;
  const entries: { id: string; text: string; start: number; end: number }[] = [];
  const pattern = /<!-- halo-memory:([\w-]+) updated:[^\n]* -->\r?\n([\s\S]*?)\r?\n<!-- \/halo-memory -->|([^\n]+(?:\n(?!\r?\n|<!-- halo-memory:)[^\n]+)*)/g;
  for (const match of markdown.slice(bodyStart).matchAll(pattern)) {
    const text = (match[2] ?? match[3] ?? '').trim();
    if (!text) continue;
    entries.push({ id: match[1] ?? `manual-${bodyStart + match.index}-${contentHash(text).slice(0, 12)}`, text,
      start: bodyStart + match.index, end: bodyStart + match.index + match[0].length });
  }
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error('MEMORY.md: duplicate entry IDs; repair the file before editing.');
  const managed = entries.filter((entry) => !entry.id.startsWith('manual-')).length;
  if ([...markdown.slice(bodyStart).matchAll(/<!-- halo-memory:/g)].length !== managed
    || [...markdown.slice(bodyStart).matchAll(/<!-- \/halo-memory -->/g)].length !== managed) throw new Error('MEMORY.md: invalid entry markers; repair the file before editing.');
  return entries;
}

function block(id: string, text: string) {
  if (text.includes('<!--') || text.includes('## Memories')) throw new HttpError(400, 'Memory text contains reserved Markdown markers.');
  return `<!-- halo-memory:${id} updated:${new Date().toISOString()} -->\n${text}\n<!-- /halo-memory -->`;
}

export class WorkspaceMemory {
  readonly directory: string;
  readonly store: Store;
  constructor(directory: string, store: Store) { this.directory = directory; this.store = store; }

  recover() {
    for (const pending of this.store.pendingMemoryWrites()) this.#recover(pending);
  }

  #recover(pending: z.infer<typeof memoryWrite>): string | undefined {
    try {
      if (contentHash(readWorkspaceFile(this.directory, 'MEMORY.md')) === pending.afterHash) {
        return this.store.completeMemoryWrite(pending.taskId);
      }
    } catch { /* Unreadable files cannot prove the outcome of a previous write. */ }
    this.store.markMemoryUncertain(pending.taskId);
    return undefined;
  }

  change(input: { taskId: number; runId: string; version: string; change: z.infer<typeof memoryChange> }): string {
    const parent = required(this.store.getRun(input.runId));
    if (parent.trigger !== 'manual' || parent.scheduleId !== null || this.store.subagentForRun(parent.id)) throw new HttpError(403, 'Memory tools are available only in private user conversations.');
    if (parent.cancelRequested || isTerminal(parent.status) || this.store.isSuperseding(parent)) throw new HttpError(409, 'The task has stopped or changed.');
    const previous = this.store.getMemoryWrite(input.taskId);
    if (previous) {
      if (previous.runId !== input.runId) throw new HttpError(409, 'Memory receipt belongs to another task.');
      if (previous.state === 'completed') return previous.result;
      if (previous.state === 'pending') {
        const recovered = this.#recover(previous);
        if (recovered !== undefined) return recovered;
      }
      throw new HttpError(409, 'Previous memory write has an uncertain outcome. Inspect MEMORY.md before starting a new task.');
    }
    const before = readWorkspaceFile(this.directory, 'MEMORY.md');
    const version = contentHash(before);
    const entries = memoryEntries(before);
    if (version !== input.version) throw new HttpError(409, `MEMORY.md changed. Read the current entries and retry with this version: ${JSON.stringify({ version, entries: entries.map(({ id, text }) => ({ id, text })) })}`);
    const change = memoryChange.parse(input.change);
    const existing = change.action === 'remember' ? undefined : required(entries.find((entry) => entry.id === change.id), 'Memory entry not found.');
    const duplicate = change.action === 'forget_memory' ? undefined : entries.find((entry) => entry.id !== existing?.id && entry.text === change.text);
    if (duplicate && existing) throw new HttpError(409, `This text already exists as ${duplicate.id}. Remove the obsolete entry to merge memories.`);
    if (duplicate) return this.store.recordMemoryNoop(input.taskId, JSON.stringify({ message: 'Memory already exists.', id: duplicate.id, text: duplicate.text, version }));
    const id = existing?.id.startsWith('manual-') ? randomUUID() : existing?.id ?? randomUUID();
    const replacement = change.action === 'forget_memory' ? '' : block(id, change.text);
    const after = existing ? before.slice(0, existing.start) + replacement + before.slice(existing.end)
      : `${before.trimEnd() || MEMORY_TEMPLATE.trimEnd()}\n\n${replacement}\n`;
    if (Buffer.byteLength(after) > 32 * 1024) throw new HttpError(413, 'MEMORY.md exceeds 32 KiB. Merge or shorten existing entries first.');
    const result = JSON.stringify({ message: change.action === 'forget_memory' ? 'Memory removed.' : 'Memory saved.', id,
      text: change.action === 'forget_memory' ? existing?.text : change.text, version: contentHash(after) });
    this.store.prepareMemoryWrite({ taskId: input.taskId, runId: input.runId, beforeHash: version, afterHash: contentHash(after), result,
      entryId: change.action === 'forget_memory' ? required(existing).id : id, contentHash: contentHash(change.action === 'forget_memory' ? required(existing).text : change.text), action: change.action, state: 'pending' });
    try {
      replaceWorkspaceFile(this.directory, 'MEMORY.md', after, version);
      return this.store.completeMemoryWrite(input.taskId);
    } catch (error) {
      this.#recover(required(this.store.getMemoryWrite(input.taskId)));
      throw error;
    }
  }
}
