import { chmodSync, lstatSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function acquireDataLock(directory: string): () => void {
  const path = join(directory, '.halo-lock');
  try {
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error('Expected a regular Halo lock file.');
    if ((info.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
  }
  const lock = new DatabaseSync(path);
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (cause) {
    lock.close();
    throw new Error('This Halo data directory is already in use.', { cause });
  }
  return () => { if (lock.isOpen) lock.close(); };
}
