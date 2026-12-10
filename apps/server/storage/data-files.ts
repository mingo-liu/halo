import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const databases = ['app.sqlite', 'pi.sqlite'];
const files = z.enum([
  'app.sqlite', 'app.sqlite-wal', 'app.sqlite-shm', 'app.sqlite-journal',
  'pi.sqlite', 'pi.sqlite-wal', 'pi.sqlite-shm', 'pi.sqlite-journal', 'connector.key',
]);
const journalName = '.reset-state.json';
const temporaryName = '.reset-state.tmp';
const journal = z.strictObject({
  version: z.literal(1), id: z.uuid(), phase: z.enum(['staging', 'initializing', 'restoring', 'committed']),
  files: z.array(files).refine((names) => new Set(names).size === names.length && databases.every((name) => names.some((file) => file === name))),
});
type Reset = z.infer<typeof journal>;

async function pathInfo(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function hasFile(path: string): Promise<boolean> {
  const info = await pathInfo(path);
  if (info && !info.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return info !== undefined;
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function writeJournal(directory: string, reset: Reset): Promise<void> {
  const temporary = join(directory, temporaryName);
  await rm(temporary, { force: true });
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(reset));
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temporary, join(directory, journalName));
  await syncPath(directory);
}

async function readJournal(directory: string): Promise<Reset | undefined> {
  const path = join(directory, journalName);
  let reset: Reset | undefined;
  if (await hasFile(path)) {
    try { reset = journal.parse(JSON.parse(await readFile(path, 'utf8'))); }
    catch (cause) { throw new Error(`Cannot read Halo reset record at ${path}`, { cause }); }
  }
  for (const name of await readdir(directory)) {
    if (name.startsWith('.reset-') && name !== journalName && name !== temporaryName && name !== (reset && `.reset-${reset.id}`)) {
      throw new Error(`Unrecognized Halo reset files at ${join(directory, name)}`);
    }
  }
  return reset;
}

async function workspaceFiles(directory: string) {
  const present: z.infer<typeof files>[] = [];
  for (const name of files.options) if (await hasFile(join(directory, name))) present.push(name);
  return present;
}

function requireDatabases(directory: string, present: readonly string[]): void {
  for (const name of databases) {
    if (!present.includes(name)) throw new Error(`Missing Halo database ${join(directory, name)}`);
  }
}

async function moveFiles(from: string, to: string, names: readonly string[]): Promise<void> {
  for (const name of names) await rename(join(from, name), join(to, name));
  if (names.length) {
    await syncPath(to);
    await syncPath(from);
  }
}

// Call with the data directory locked and both database handles closed.
export async function stageWorkspace(directory: string): Promise<Reset> {
  if (await readJournal(directory)) throw new Error(`A previous Halo reset remains in ${directory}`);
  const present = await workspaceFiles(directory);
  requireDatabases(directory, present);
  for (const name of present) await syncPath(join(directory, name));
  const reset: Reset = { version: 1, id: randomUUID(), phase: 'staging', files: present };
  await writeJournal(directory, reset);
  const staged = join(directory, `.reset-${reset.id}`);
  await mkdir(staged, { mode: 0o700 });
  await syncPath(directory);
  await moveFiles(directory, staged, present);
  const initializing: Reset = { ...reset, phase: 'initializing' };
  await writeJournal(directory, initializing);
  return initializing;
}

export async function commitWorkspace(directory: string, reset: Reset): Promise<void> {
  const present = await workspaceFiles(directory);
  requireDatabases(directory, present);
  for (const name of present) await syncPath(join(directory, name));
  await syncPath(directory);
  await writeJournal(directory, { ...reset, phase: 'committed' });
}

async function discardJournal(directory: string, staged: string, stagedFiles: readonly string[]): Promise<void> {
  for (const name of stagedFiles) await rm(join(staged, name), { force: true });
  if (await pathInfo(staged)) await rmdir(staged);
  // Keep the journal until the removal of its staging directory is durable.
  await syncPath(directory);
  await rm(join(directory, temporaryName), { force: true });
  await rm(join(directory, journalName));
  await syncPath(directory);
}

export async function recoverWorkspace(directory: string, options?: {
  onCleanupError?: (error: unknown) => void;
  requireWorkspace?: boolean;
}): Promise<'none' | 'restored' | 'committed'> {
  const reset = await readJournal(directory);
  if (!reset) {
    if (options?.requireWorkspace) requireDatabases(directory, await workspaceFiles(directory));
    return 'none';
  }
  const staged = join(directory, `.reset-${reset.id}`);
  const stageInfo = await pathInfo(staged);
  if (stageInfo && !stageInfo.isDirectory()) throw new Error(`Expected a reset directory at ${staged}`);
  const saved = stageInfo ? await workspaceFiles(staged) : [];
  if (stageInfo && (await readdir(staged)).some((name) => !saved.some((file) => file === name && reset.files.includes(file)))) {
    throw new Error(`Unexpected files in Halo reset directory ${staged}`);
  }
  const current = await workspaceFiles(directory);
  if (reset.phase === 'committed') {
    requireDatabases(directory, current);
    await syncPath(directory);
    try { await discardJournal(directory, staged, saved); }
    catch (error) {
      if (!options?.onCleanupError) throw error;
      options.onCleanupError(error);
    }
    return 'committed';
  }
  if (reset.phase === 'initializing') {
    if (saved.length !== reset.files.length) throw new Error(`Incomplete Halo reset snapshot at ${staged}`);
    // Remove the new files before recording that the live directory can contain restored originals.
    for (const name of current) await rm(join(directory, name));
    await syncPath(directory);
    await writeJournal(directory, { ...reset, phase: 'restoring' });
  } else if (current.some((name) => !reset.files.includes(name))
    || reset.files.some((name) => saved.includes(name) === current.includes(name))) {
    throw new Error(`Halo reset files do not match ${join(directory, journalName)} and ${staged}`);
  }
  await moveFiles(staged, directory, saved);
  await discardJournal(directory, staged, []);
  return 'restored';
}
