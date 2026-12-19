import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { executionMode, sandboxAccessScope } from '../../../packages/contracts/permissions.ts';
import { HttpError } from '../errors.ts';

const destination = z.string().max(259).regex(/^[a-z0-9.-]+:[1-9][0-9]{0,4}$/i).refine((value) => {
  const [host, port] = value.toLowerCase().split(':');
  return !!host && host.includes('.') && !isIP(host) && host.length <= 253 && !host.endsWith('.localhost')
    && host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && /[a-z]/.test(host.split('.').at(-1) ?? '') && Number(port) <= 65535;
}, 'Use a hostname and explicit TCP port.').transform((value) => value.toLowerCase());
const paths = z.array(z.string().min(1).max(4096)).max(16);
const domains = z.array(destination).max(16);
const resources = z.object({
  writePaths: paths.default([]),
  domains: domains.default([]),
}).strict();
const deploymentResources = resources.extend({ writePaths: paths.refine((list) => list.every(isAbsolute)).default([]) });
export const sandboxSettings = z.object({
  mode: executionMode.default('full'),
  manual: deploymentResources.default({ writePaths: [], domains: [] }),
  full: deploymentResources.default({ writePaths: [], domains: [] }),
}).strict();
export type SandboxSettings = z.infer<typeof sandboxSettings>;
export type SandboxResources = z.infer<typeof resources>;
export const defaultSandboxSettings = sandboxSettings.parse({});
const bashArguments = z.object({ command: z.string(), sandbox: resources.optional() });
const fileArguments = z.object({ path: z.string() });
export type SandboxApprovalScope = z.infer<typeof sandboxAccessScope>;

const appRoot = fileURLToPath(new URL('../../../', import.meta.url));
export function inside(parent: string, candidate: string): boolean {
  const name = relative(parent, candidate);
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
}

export class SandboxPolicy {
  readonly settings: SandboxSettings;
  readonly workspace: string;
  readonly #workspacePath: string;
  readonly #protected: string[];
  readonly #configuredFiles: Map<string, string>;
  readonly #version: string;

  constructor(settings: SandboxSettings, workspace: string, dataDir: string, policyFile?: string) {
    this.settings = settings;
    this.#workspacePath = resolve(workspace);
    this.workspace = realpathSync(workspace);
    this.#protected = [realpathSync(dataDir), realpathSync(appRoot), join(this.workspace, 'SOUL.md'),
      join(this.workspace, 'MEMORY.md'), join(this.workspace, 'memories'), ...(policyFile ? [realpathSync(policyFile)] : [])];
    const paths = settings[settings.mode].writePaths;
    this.#configuredFiles = new Map();
    for (const path of paths) {
      const file = this.#externalFile(path);
      if (file) this.#configuredFiles.set(resolve(path), file);
      else console.warn('Skipping unavailable sandbox file:', path);
    }
    this.#version = hash([settings, this.workspace, [...this.#configuredFiles]]);
  }

  #externalFile(path: string, expected?: string): string | undefined {
    let file: string;
    try {
      file = realpathSync(path);
      if (expected && file !== expected) return undefined;
      const info = lstatSync(file);
      if (!info.isFile() || info.nlink !== 1) return undefined;
    } catch { return undefined; }
    if (this.#protected.some((protectedPath) => inside(protectedPath, file))) {
      throw new HttpError(403, '只能授权配置中已存在的普通文件，受保护的路径不可访问。');
    }
    return file;
  }

  #approvedPath(path: string): string {
    const actual = this.#externalFile(path);
    if (!actual) throw new HttpError(403, '只能授权已存在且没有硬链接的普通文件。');
    if (this.#configuredFiles.get(resolve(path)) === actual || this.#configuredFiles.get(actual) === actual ||
      [...this.#configuredFiles.values()].includes(actual)) return actual;
    throw new HttpError(403, '文件不在部署允许访问的范围内。');
  }

  plan(tool: string, args: unknown): { grant: SandboxResources; approval?: SandboxApprovalScope } {
    if (tool === 'read') return { grant: { writePaths: [], domains: [] } };
    if (this.settings.mode === 'full') {
      if (tool === 'bash') {
        const requested = bashArguments.parse(args).sandbox;
        if (requested) {
          requested.writePaths.forEach((path) => this.#approvedPath(resolve(this.workspace, path)));
          if (requested.domains.some((domain) => !this.settings.full.domains.includes(domain))) {
            throw new HttpError(403, '联网目的地不在部署允许的范围内。');
          }
        }
      }
      const writePaths = new Set<string>();
      for (const [path, file] of this.#configuredFiles) {
        if (this.#externalFile(path, file) === file) writePaths.add(file);
        else console.warn('Skipping changed sandbox file:', path);
      }
      return { grant: { writePaths: [...writePaths], domains: tool === 'bash' ? this.settings.full.domains : [] } };
    }
    let command: string | undefined;
    let grant: SandboxResources = { writePaths: [], domains: [] };
    if (tool === 'bash') {
      const parsed = bashArguments.parse(args);
      command = parsed.command;
      grant = parsed.sandbox ?? grant;
    } else if (tool === 'write' || tool === 'edit') {
      const path = resolve(this.workspace, fileArguments.parse(args).path);
      if (!inside(this.workspace, path) && !inside(this.#workspacePath, path)) grant.writePaths.push(path);
    }
    const writePaths = [...new Set(grant.writePaths.map((path) => this.#approvedPath(resolve(this.workspace, path))))].sort();
    const requestedDomains = [...new Set(grant.domains)].sort();
    if (requestedDomains.some((domain) => !this.settings.manual.domains.includes(domain))) {
      throw new HttpError(403, '联网目的地不在部署允许申请的范围内。');
    }
    grant = { writePaths, domains: requestedDomains };
    return writePaths.length || requestedDomains.length
      ? { grant, approval: { cwd: this.workspace, command, ...grant } }
      : { grant };
  }

  digest(run: { id: string; revision: number }, callId: string, tool: string, args: string, scope: SandboxApprovalScope): string {
    return hash([this.#version, run.id, run.revision, callId, tool, args, scope]);
  }
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
