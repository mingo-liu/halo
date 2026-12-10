import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stageWorkspace } from '../apps/server/storage/data-files.ts';

const execute = promisify(execFile);
const backupScript = fileURLToPath(new URL('../apps/server/storage/backup.ts', import.meta.url));

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'halo-backup-'));
  const data = join(directory, 'data');
  const home = join(directory, 'home');
  const workspace = join(home, '.halo', 'workspace');
  await mkdir(data);
  for (const name of ['app.sqlite', 'pi.sqlite']) {
    const db = new DatabaseSync(join(data, name));
    try { db.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('PERSISTED_DB_MARKER')"); }
    finally { db.close(); }
  }
  return { directory, data, workspace, env: { ...process.env, HOME: home, HALO_DATA_DIR: data } };
}

test('backup and restore retain generated workspace files, permissions and relative symlinks with both databases', async () => {
  const state = await fixture();
  try {
    await mkdir(join(state.workspace, 'output'), { recursive: true });
    await writeFile(join(state.workspace, 'output', 'run.sh'), '#!/bin/sh\nprintf result', { mode: 0o750 });
    const binary = Buffer.from([0, 1, 127, 255]);
    await writeFile(join(state.workspace, 'output', 'result.bin'), binary);
    await symlink('output/result.bin', join(state.workspace, 'latest'));
    await writeFile(join(state.data, 'connector.key'), 'FIXTURE_CONNECTION_KEY', { mode: 0o600 });
    const { stdout } = await execute(process.execPath, [backupScript, join(state.directory, 'backups')], { env: state.env });
    const snapshot = stdout.trim();
    assert.equal(await readFile(join(snapshot, 'connector.key'), 'utf8'), 'FIXTURE_CONNECTION_KEY');
    assert.equal((await stat(join(snapshot, 'connector.key'))).mode & 0o777, 0o600);
    await rm(state.workspace, { recursive: true });
    await cp(join(snapshot, 'workspace'), state.workspace, { recursive: true, verbatimSymlinks: true });
    assert.equal(await readFile(join(state.workspace, 'output', 'run.sh'), 'utf8'), '#!/bin/sh\nprintf result');
    assert.equal((await stat(join(state.workspace, 'output', 'run.sh'))).mode & 0o777, 0o750);
    assert.deepEqual(await readFile(join(state.workspace, 'output', 'result.bin')), binary);
    assert.equal(await readlink(join(state.workspace, 'latest')), 'output/result.bin');
    assert.deepEqual(await readFile(join(state.workspace, 'latest')), binary);
    for (const name of ['app.sqlite', 'pi.sqlite']) {
      const db = new DatabaseSync(join(snapshot, name), { readOnly: true });
      try { assert.equal(db.prepare('SELECT value FROM marker').get()?.value, 'PERSISTED_DB_MARKER'); }
      finally { db.close(); }
    }
    assert.equal((await readdir(join(state.directory, 'backups'))).length, 1);
  } finally { await rm(state.directory, { recursive: true, force: true }); }
});

test('older instances without a workspace can still be backed up', async () => {
  const state = await fixture();
  try {
    const { stdout } = await execute(process.execPath, [backupScript, join(state.directory, 'backups')], { env: state.env });
    assert.deepEqual((await readdir(stdout.trim())).sort(), ['app.sqlite', 'pi.sqlite']);
  } finally { await rm(state.directory, { recursive: true, force: true }); }
});

test('backup recovers an interrupted reset before reading either database', async () => {
  const state = await fixture();
  try {
    await stageWorkspace(state.data);
    const replacement = new DatabaseSync(join(state.data, 'app.sqlite'));
    try { replacement.exec('CREATE TABLE incomplete_reset (value TEXT)'); }
    finally { replacement.close(); }

    const { stdout } = await execute(process.execPath, [backupScript, join(state.directory, 'backups')], { env: state.env });
    for (const name of ['app.sqlite', 'pi.sqlite']) {
      const db = new DatabaseSync(join(stdout.trim(), name), { readOnly: true });
      try { assert.equal(db.prepare('SELECT value FROM marker').get()?.value, 'PERSISTED_DB_MARKER'); }
      finally { db.close(); }
    }
  } finally { await rm(state.directory, { recursive: true, force: true }); }
});

test('a backup destination inside the workspace fails without publishing a partial snapshot or changing generated files', async () => {
  const state = await fixture();
  try {
    await mkdir(state.workspace, { recursive: true });
    await writeFile(join(state.workspace, 'keep.txt'), 'KEEP_GENERATED_FILE');
    const destination = join(state.workspace, 'backups');
    await assert.rejects(execute(process.execPath, [backupScript, destination], { env: state.env }));
    assert.equal(await readFile(join(state.workspace, 'keep.txt'), 'utf8'), 'KEEP_GENERATED_FILE');
    assert.deepEqual(await readdir(destination), []);
  } finally { await rm(state.directory, { recursive: true, force: true }); }
});
