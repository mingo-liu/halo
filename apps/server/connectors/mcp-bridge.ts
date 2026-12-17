import { createHash } from 'node:crypto';
import { defineTool } from '@earendil-works/pi-durable';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import type { StoredRun } from '../storage/store.ts';
import { CONNECTOR_TOOLS } from './catalog.ts';
import type { ConnectorToolSpec } from './catalog.ts';
import type { ConnectorManager } from './manager.ts';

function textResult(text: string) {
  const type: 'text' = 'text';
  return { output: [{ type, text }] };
}

export function connectorWriteDigest(
  run: Pick<StoredRun, 'id' | 'revision'>,
  callId: string,
  toolName: string,
  args: unknown,
  serviceRevision: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify([run.id, run.revision, callId, toolName, args, serviceRevision]))
    .digest('hex');
}

export function buildConnectorTools(
  connectors: ConnectorManager,
  ensureRun: (conversationId: number) => StoredRun,
  permittedRead: <T>(group: string, taskId: number, action: () => Promise<T>) => Promise<T>,
  permittedWrite: <T>(
    spec: ConnectorToolSpec,
    run: StoredRun,
    taskId: number,
    callId: string,
    args: Record<string, unknown>,
    action: () => Promise<T>,
  ) => Promise<T>,
): ToolRegistration[] {
  return CONNECTOR_TOOLS.map((spec) => defineTool({
    name: spec.haloName,
    replay: spec.replay,
    ...(spec.mode === 'write' ? { executionMode: 'sequential' as const } : {}),
    description: spec.modelDescription,
    parameters: spec.parameters,
    async execute(args, api, context) {
      const run = ensureRun(api.conversationId);
      const action = () => connectors.callTool(spec.serviceId, spec.mcpName, args, context.abortSignal);
      const output = spec.mode === 'write'
        ? await permittedWrite(spec, run, api.taskId, api.callId, args, action)
        : await permittedRead(spec.permissionGroup, api.taskId, action);
      return textResult(output);
    },
  }));
}
