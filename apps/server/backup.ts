import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { acquireDataLock } from './data-lock.ts';

const data = resolve(process.env.HALO_DATA_DIR ?? 'data');
const destination = resolve(process.argv[2] ?? 'backups');
const release = acquireDataLock(data);
let working: string | undefined;
try {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  working = await mkdtemp(join(destination, '.halo-'));
  for (const name of ['app.sqlite', 'pi.sqlite']) {
    const db = new DatabaseSync(join(data, name), { readOnly: true });
    try { await backup(db, join(working, name)); }
    finally { db.close(); }
  }
  const output = join(destination, new Date().toISOString().replaceAll(/[:.]/g, '-') + '-' + working.slice(-6));
  await rename(working, output);
  working = undefined;
  process.stdout.write(`${output}\n`);
} finally {
  release();
  if (working) await rm(working, { recursive: true, force: true });
}
