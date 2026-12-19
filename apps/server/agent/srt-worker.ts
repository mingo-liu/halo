import { createInterface } from 'node:readline';
import { isAbsolute, join, relative, sep } from 'node:path';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { err, ExecutionError, FileError, ok } from '@earendil-works/pi-durable/env';
import type { BinaryReader, Result } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { request } from './srt-protocol.ts';
import type { Request, Response } from './srt-protocol.ts';

const env = new NodeExecutionEnv({ cwd: process.cwd() });
const abort = new AbortController();
const context = withAbortSignal(abort.signal, BACKGROUND_CONTEXT);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdin.once('end', () => abort.abort());
let reader: BinaryReader | undefined;
const [, , workspace, realWorkspace, scratch] = process.argv;
// SRT can set its own TMPDIR. Pi's output spill belongs in this invocation's scratch directory.
if (scratch) process.env.TMPDIR = scratch;

function sandboxPath(path: string): string {
  if (!workspace || !realWorkspace || !isAbsolute(path)) return path;
  const child = relative(workspace, path);
  return child === '..' || child.startsWith('..' + sep) || isAbsolute(child) ? path : join(realWorkspace, child);
}

function send(message: Response): void {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function execute(call: Request): Promise<Result<unknown, FileError | ExecutionError>> {
  switch (call.operation) {
    case 'absolutePath': return env.absolutePath(sandboxPath(call.path), context);
    case 'exists': return env.exists(sandboxPath(call.path), context);
    case 'fileInfo': return env.fileInfo(sandboxPath(call.path), context);
    case 'readTextFile': return env.readTextFile(sandboxPath(call.path), context);
    case 'writeFile': return env.writeFile(sandboxPath(call.path), call.binary ? Buffer.from(call.text, 'base64') : call.text, context);
    case 'openReader': {
      if (reader) return err(new FileError('invalid', 'A sandbox reader is already open.'));
      const result = await env.openBinaryReader(sandboxPath(call.path), { noFollow: call.noFollow }, context);
      if (!result.ok) return result;
      reader = result.value;
      return ok(undefined);
    }
    case 'readerInfo':
    case 'readerRead':
    case 'readerScan':
    case 'closeReader': {
      if (!reader) return err(new FileError('invalid', 'No sandbox reader is open.'));
      if (call.operation === 'readerInfo') return reader.info(context);
      if (call.operation === 'readerScan') return reader.scanLines(call.range, context);
      if (call.operation === 'readerRead') {
        const result = await reader.read(call.offset, call.length, context);
        return result.ok ? ok(Buffer.from(result.value).toString('base64')) : result;
      }
      await reader.close(BACKGROUND_CONTEXT);
      reader = undefined;
      return ok(undefined);
    }
    case 'exec': return env.exec(call.command, {
      ...call.options, cwd: call.options.cwd && sandboxPath(call.options.cwd), inheritEnv: true,
      onOutput: (text, _context, info) => send({ type: 'output', text, info }),
    }, context);
  }
}

try {
  for await (const line of input) {
    try {
      const result = await execute(request.parse(JSON.parse(line)));
      if (result.ok) send({ type: 'result', value: result.value ?? null });
      else send({ type: 'error', code: result.error.code, message: result.error.message,
        ...(result.error instanceof ExecutionError && result.error.spillPath ? { spillPath: result.error.spillPath } : {}) });
    } catch (error) {
      send({ type: 'error', code: 'unknown', message: error instanceof Error ? error.message : 'Sandbox worker failed.' });
    }
  }
} finally {
  await reader?.close(BACKGROUND_CONTEXT);
  await env.cleanup(BACKGROUND_CONTEXT);
}
