import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function acquireDataLock(directory: string): () => void {
  const lock = new DatabaseSync(join(directory, '.halo-lock'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (cause) {
    lock.close();
    throw new Error('This Halo data directory is already in use.', { cause });
  }
  return () => lock.close();
}
