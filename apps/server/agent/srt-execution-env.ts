import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { lstat, mkdtemp, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { err, ExecutionError, FileError, ok } from '@earendil-works/pi-durable/env';
import type { BinaryReader, ExecutionEnv, Result, ShellExecOptions, ShellExecResult, ShellOutputInfo } from '@earendil-works/pi-durable/env';
import { z } from 'zod';
import { executionErrorCode, fileErrorCode, fileInfo, lineScan, response, shellResult } from './srt-protocol.ts';
import type { Request, Response } from './srt-protocol.ts';
import { inside } from './sandbox-policy.ts';
import type { SandboxResources } from './sandbox-policy.ts';

const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('@anthropic-ai/sandbox-runtime')));
const worker = fileURLToPath(new URL('./srt-worker.ts', import.meta.url));
const protocol = fileURLToPath(new URL('./srt-protocol.ts', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const nodeDirectory = dirname(process.execPath);
const searchPath = [nodeDirectory, '/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin'].join(':');
const nothing = z.null().transform(() => undefined);

const DEFAULT_SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type FinalResponse = Exclude<Response, { type: 'output' }>;

export class SrtExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #workspace: string;
  readonly #dataDir: string;
  #process: Promise<SandboxProcess> | undefined;
  #readOnly = false;
  #spillPath: string | undefined;
  #grant: SandboxResources = { writePaths: [], domains: [] };
  readonly #policyFile: string | undefined;

  constructor(cwd: string, workspace: string, dataDir: string, policyFile?: string) {
    this.cwd = cwd;
    this.id = 'halo-srt:' + workspace;
    this.#workspace = workspace;
    this.#dataDir = dataDir;
    this.#policyFile = policyFile;
  }

  static async verify(workspace: string, dataDir: string): Promise<void> {
    const env = new SrtExecutionEnv(workspace, workspace, dataDir);
    try {
      const result = await env.fileInfo('.', withAbortSignal(AbortSignal.timeout(5000), BACKGROUND_CONTEXT));
      if (!result.ok) throw result.error;
      if (result.value.kind !== 'directory') throw new Error('Halo workspace is not a directory.');
    } finally {
      await env.cleanup();
    }
  }

  static async cleanupStaleSpills(options?: { baseDir?: string; maxAgeMs?: number; now?: number }): Promise<number> {
    const baseDir = options?.baseDir ?? tmpdir();
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_SPILL_MAX_AGE_MS;
    const now = options?.now ?? Date.now();
    let entries: string[];
    try {
      entries = await readdir(baseDir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of entries) {
      if (!name.startsWith('halo-srt-')) continue;
      const candidate = join(baseDir, name);
      try {
        const info = await lstat(candidate);
        if (!info.isDirectory()) continue;
        // A crash can leave policy.json behind. Use its age alongside the session and scratch directory.
        const policy = await lstat(join(candidate, 'policy.json')).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
          throw error;
        });
        const tmpInfo = await lstat(join(candidate, 'tmp')).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
          throw error;
        });
        const lastModified = Math.max(info.mtimeMs, tmpInfo?.mtimeMs ?? 0, policy?.mtimeMs ?? 0);
        if (now - lastModified < maxAgeMs) continue;
        await rm(candidate, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Skip unreadable or concurrently removed entries so cleanup of remaining directories proceeds.
      }
    }
    return removed;
  }

  restrictWrites(): void { this.#readOnly = true; }
  grant(resources: SandboxResources): void { this.#grant = resources; }

  async #open(): Promise<SandboxProcess> {
    const [workspace, cwd, dataDir, temporary] = await Promise.all([
      realpath(this.#workspace), realpath(this.cwd), realpath(this.#dataDir), realpath(tmpdir()),
    ]);
    if (!inside(workspace, cwd) || inside(workspace, dataDir) || inside(workspace, root)) {
      throw new Error('Halo workspace overlaps a protected directory or the working directory is outside it.');
    }
    const session = await mkdtemp(join(temporary, 'halo-srt-'));
    try {
      const scratch = join(session, 'tmp');
      await mkdir(scratch);
      const settings = join(session, 'policy.json');
      const protectedFiles = [join(root, '.env'), join(workspace, 'SOUL.md'), join(workspace, 'MEMORY.md'), join(workspace, 'memories'),
        ...(this.#policyFile ? [await realpath(this.#policyFile)] : [])];
      const literal = (path: string) => ({ path, literal: true });
      const runtime = [
        '/usr', '/bin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/ssl/certs',
        '/System', '/private/etc/ssl', '/opt/homebrew/Cellar', '/opt/homebrew/opt', '/opt/homebrew/bin',
        resolve(nodeDirectory, '..', 'lib'), process.execPath,
        worker, protocol, join(root, 'package.json'), join(root, 'node_modules'),
      ];
      await writeFile(settings, JSON.stringify({
        filesystem: {
          denyRead: ['/', dataDir, ...protectedFiles].map(literal),
          allowRead: [workspace, scratch, ...runtime, ...this.#grant.writePaths].map(literal),
          allowWrite: (this.#readOnly ? [scratch] : [workspace, scratch, ...this.#grant.writePaths]).map(literal),
          // When a workspace is nested under dataDir, the workspace write allowlist already excludes its siblings.
          denyWrite: [...(inside(dataDir, workspace) ? [] : [dataDir]), ...protectedFiles, settings].map(literal),
        },
        network: {
          allowedDomains: this.#grant.domains, deniedDomains: [], strictAllowlist: true,
          deniedResolvedAddresses: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7'],
        },
        enableWeakerNestedSandbox: false,
      }), { mode: 0o600 });
      const child = spawn(process.execPath, [cli, '--settings', settings, '--', process.execPath, worker, this.#workspace, workspace, scratch], {
        cwd, stdio: 'pipe', detached: true,
        env: { PATH: searchPath, HOME: scratch, TMPDIR: scratch, LANG: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null' },
      });
      return new SandboxProcess(child, session);
    } catch (error) {
      await rm(session, { recursive: true, force: true });
      throw error;
    }
  }

  async #request(call: Request, context: Context, onOutput?: (text: string, info: ShellOutputInfo) => void) {
    context.abortSignal?.throwIfAborted();
    this.#process ??= this.#open().catch((error: unknown) => {
      this.#process = undefined;
      throw error;
    });
    const sandbox = await this.#process;
    return sandbox.request(call, context, onOutput);
  }

  async #file<T>(call: Request, schema: z.ZodType<T>, context: Context): Promise<Result<T, FileError>> {
    try {
      const result = await this.#request(call, context);
      if (result.type === 'result') return ok(schema.parse(result.value));
      const code = fileErrorCode.safeParse(result.code);
      return err(new FileError(code.success ? code.data : 'unknown', result.message));
    } catch (error) {
      return err(new FileError(context.abortSignal?.aborted ? 'aborted' : 'unknown', errorMessage(error)));
    }
  }

  absolutePath(path: string, context: Context) { return this.#file({ operation: 'absolutePath', path }, z.string(), context); }
  exists(path: string, context: Context) { return this.#file({ operation: 'exists', path }, z.boolean(), context); }
  fileInfo(path: string, context: Context) { return this.#file({ operation: 'fileInfo', path }, fileInfo, context); }
  readTextFile(path: string, context: Context) { return this.#file({ operation: 'readTextFile', path }, z.string(), context); }
  writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.#file({ operation: 'writeFile', path, binary: typeof content !== 'string',
      text: typeof content === 'string' ? content : Buffer.from(content).toString('base64') }, nothing, context);
  }

  async openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    const result = await this.#file({ operation: 'openReader', path, noFollow: options?.noFollow ?? false }, nothing, context);
    if (!result.ok) return result;
    return ok({
      info: (ctx) => this.#file({ operation: 'readerInfo' }, fileInfo, ctx),
      read: (offset, length, ctx) => this.#file({ operation: 'readerRead', offset, length },
        z.string().transform((value) => Buffer.from(value, 'base64')), ctx),
      scanLines: (range, ctx) => this.#file({ operation: 'readerScan', range }, lineScan, ctx),
      close: async (ctx) => { await this.#file({ operation: 'closeReader' }, nothing, ctx); },
    });
  }

  async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    try {
      const result = await this.#request({
        operation: 'exec', command: typeof command === 'string' ? command : [...command],
        options: { cwd: options?.cwd === this.cwd ? undefined : options?.cwd, timeout: options?.timeout,
          window: options?.window, spill: options?.spill },
      }, context, (text, info) => options?.onOutput?.(text, context, info));
      if (result.type === 'result') {
        const output = shellResult.parse(result.value);
        this.#spillPath = output.spillPath;
        return ok(output);
      }
      const code = executionErrorCode.safeParse(result.code);
      const error = new ExecutionError(code.success ? code.data : 'unknown', result.message);
      error.spillPath = result.spillPath;
      this.#spillPath = result.spillPath;
      return err(error);
    } catch (error) {
      return err(new ExecutionError(context.abortSignal?.aborted ? 'aborted' : 'unknown', errorMessage(error)));
    }
  }

  async cleanup(): Promise<void> {
    const sandbox = await this.#process?.catch(() => undefined);
    await sandbox?.close(this.#spillPath);
  }

  // CodingTools uses the methods above. Other filesystem operations have no host-side fallback.
  joinPath = unavailable;
  openTextLineReader = unavailable;
  readTextLines = unavailable;
  readBinaryFile = unavailable;
  appendFile = unavailable;
  truncateFile = unavailable;
  flushFile = unavailable;
  flushDir = unavailable;
  renameFile = unavailable;
  listDir = unavailable;
  openDirReader = unavailable;
  watch = unavailable;
  canonicalPath = unavailable;
  createDir = unavailable;
  remove = unavailable;
  createTempDir = unavailable;
  createTempFile = unavailable;
}

async function unavailable(): Promise<Result<never, FileError>> {
  return err(new FileError('not_supported', 'Operation unavailable in the Halo sandbox.'));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'SRT execution failed.';
}

class SandboxProcess {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #session: string;
  readonly #lines: ReturnType<typeof createInterface>;
  readonly #closed: Promise<void>;
  #closing: Promise<void> | undefined;
  #stderr = '';
  #stopped = false;
  #fail: ((error: Error) => void) | undefined;

  constructor(child: ChildProcessWithoutNullStreams, session: string) {
    this.#child = child;
    this.#session = session;
    this.#lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { this.#stderr = (this.#stderr + chunk).slice(-3000); });
    child.stdin.on('error', (error) => this.#fail?.(error));
    child.on('error', (error) => this.#fail?.(error));
    this.#closed = new Promise<void>((done) => {
      child.once('close', () => {
        this.#stopped = true;
        this.#fail?.(new Error('SRT worker exited before returning a result. ' + this.#stderr.trim()));
        done();
      });
    });
  }

  request(call: Request, context: Context, onOutput?: (text: string, info: ShellOutputInfo) => void): Promise<FinalResponse> {
    if (this.#stopped || this.#fail) return Promise.reject(new Error('SRT worker is unavailable.'));
    const signal = context.abortSignal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((done, reject) => {
      const clear = () => {
        this.#fail = undefined;
        signal?.removeEventListener('abort', abort);
        this.#lines.off('line', line);
      };
      const fail = (error: Error) => {
        clear();
        reject(error);
      };
      const abort = () => {
        this.#child.stdin.end();
        fail(new Error('SRT operation aborted.'));
      };
      const line = (text: string) => {
        try {
          const result = response.parse(JSON.parse(text));
          if (result.type === 'output') onOutput?.(result.text, result.info);
          else {
            clear();
            done(result);
          }
        } catch (error) {
          fail(new Error('Invalid response from SRT worker.', { cause: error }));
        }
      };
      this.#fail = fail;
      this.#lines.on('line', line);
      signal?.addEventListener('abort', abort, { once: true });
      this.#child.stdin.write(JSON.stringify(call) + '\n');
    });
  }

  close(spillPath: string | undefined): Promise<void> {
    this.#closing ??= this.#finish(spillPath);
    return this.#closing;
  }

  async #finish(spillPath: string | undefined): Promise<void> {
    this.#child.stdin.end();
    const timer = setTimeout(() => {
      if (this.#child.pid === undefined) return;
      try { process.kill(-this.#child.pid, 'SIGKILL'); }
      catch (error) { if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') this.#child.kill('SIGKILL'); }
    }, 1500);
    try { await this.#closed; }
    finally {
      clearTimeout(timer);
      this.#lines.close();
      const scratch = join(this.#session, 'tmp');
      if (spillPath && inside(scratch, spillPath) && spillPath !== scratch) {
        // Pi links to the spill file from command history. Keep its temporary subdirectory.
        const keep = relative(scratch, spillPath).split(sep)[0];
        await rm(join(this.#session, 'policy.json'), { force: true });
        await Promise.all((await readdir(scratch)).filter((name) => name !== keep)
          .map((name) => rm(join(scratch, name), { recursive: true, force: true })));
      } else {
        await rm(this.#session, { recursive: true, force: true });
      }
    }
  }
}
