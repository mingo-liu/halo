import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { workspaceDirectory } from '../agent/workspace-memory.ts';
import { acquireDataLock } from './data-lock.ts';
import { recoverWorkspace } from './data-files.ts';
import { MailDrafts } from './mail-drafts.ts';
import { Watches } from './watches.ts';

async function fsyncPath(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// Flush every file and directory so a published snapshot cannot be lost or truncated by a power failure.
async function fsyncTree(path: string): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await fsyncTree(join(path, name));
  } else if (!info.isFile()) return;
  await fsyncPath(path);
}

const data = resolve(process.env.HALO_DATA_DIR ?? 'data');
const destination = resolve(process.argv[2] ?? 'backups');
const workspace = workspaceDirectory();
const release = acquireDataLock(data);
let working: string | undefined;
try {
  await recoverWorkspace(data);
  await mkdir(destination, { recursive: true, mode: 0o700 });
  working = await mkdtemp(join(destination, '.halo-'));
  for (const name of ['app.sqlite', 'pi.sqlite']) {
    const db = new DatabaseSync(join(data, name), { readOnly: true });
    try { await backup(db, join(working, name)); }
    finally { db.close(); }
    // Databases hold VAPID private keys and encrypted connector credentials.
    await chmod(join(working, name), 0o600);
  }
  const copy = new DatabaseSync(join(working, 'app.sqlite'));
  try {
    MailDrafts.quarantineBackup(copy);
    Watches.quarantineBackup(copy);
  } finally { copy.close(); }
  if (existsSync(join(data, 'connector.key'))) {
    await copyFile(join(data, 'connector.key'), join(working, 'connector.key'));
    await chmod(join(working, 'connector.key'), 0o600);
  }
  if (existsSync(workspace)) await cp(workspace, join(working, 'workspace'), { recursive: true, verbatimSymlinks: true });
  await fsyncTree(working);
  const output = join(destination, new Date().toISOString().replaceAll(/[:.]/g, '-') + '-' + working.slice(-6));
  await rename(working, output);
  working = undefined;
  await fsyncPath(dirname(output));
  process.stdout.write(`${output}\n`);
} finally {
  release();
  if (working) await rm(working, { recursive: true, force: true });
}
