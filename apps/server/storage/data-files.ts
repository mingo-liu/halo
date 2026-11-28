import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const files = ['app.sqlite', 'app.sqlite-wal', 'app.sqlite-shm', 'pi.sqlite', 'pi.sqlite-wal', 'pi.sqlite-shm', 'connector.key'];

export class WorkspaceRecoveryError extends Error {}

export async function stageWorkspace(directory: string): Promise<string> {
  const staged = await mkdtemp(join(directory, '.reset-'));
  const moved: string[] = [];
  try {
    for (const name of files) {
      if (!existsSync(join(directory, name))) continue;
      await rename(join(directory, name), join(staged, name));
      moved.push(name);
    }
    return staged;
  } catch (error) {
    try {
      for (const name of moved.reverse()) await rename(join(staged, name), join(directory, name));
      await rm(staged, { recursive: true });
    } catch { throw new WorkspaceRecoveryError(`Workspace files require recovery from ${staged}`); }
    throw error;
  }
}

export async function restoreWorkspace(directory: string, staged: string): Promise<void> {
  for (const name of files) await rm(join(directory, name), { force: true });
  for (const name of files) {
    if (existsSync(join(staged, name))) await rename(join(staged, name), join(directory, name));
  }
  await rm(staged, { recursive: true });
}
