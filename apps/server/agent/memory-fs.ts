import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { MEMORY_FILE_LIMIT, memoryFilePath, topicSlug, workspaceFileLimits } from '../../../packages/contracts/workspace.ts';
import type { MemoryFilePath, TopicSlug, WorkspaceFileName } from '../../../packages/contracts/workspace.ts';
import { HttpError } from '../errors.ts';
import { contentHash, MEMORY_TEMPLATE, SOUL_TEMPLATE } from './memory-markdown.ts';

export function workspaceDirectory(configured?: string): string {
  const value = configured?.trim() || process.env.HALO_WORKSPACE_DIR?.trim();
  return value ? resolve(value) : join(homedir(), '.halo', 'workspace');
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

export function writeFileAtomically(directory: string, name: WorkspaceFileName | MemoryFilePath, content: string, version: string | null, afterExists = true): void {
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
